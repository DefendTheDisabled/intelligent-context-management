import { afterEach, describe, it, mock } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import * as fsp from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { execFileSync, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createBrotliDecompress, gunzipSync } from "node:zlib"
import * as maintenance from "../lib/log-maintenance.js"
import { reconcileCorpus, type ReconcileContext } from "../lib/log-maintenance/reconcile.js"
import { isIoFailure } from "../lib/log-maintenance/path-confinement.js"
import { createMaintenanceReporter } from "../lib/log-maintenance/reporting.js"
import { currentLogRoot } from "../lib/log-root.js"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { __resetLogSweepForTests, handleLogSweep } from "../lib/commands/log-sweep.js"
import { createIcmIpcServer } from "../lib/ipc-server.js"

// The runner's preload owns all TEMP/XDG homes; no live OpenCode instance is used.
delete process.env.OPENCODE_CONFIG_DIR
const NOW = new Date("2026-10-27T06:00:00.000Z")
const KEYS = ["2026-07-01T00-00-00-000Z", "2026-07-01T00-00-01-000Z"]
const quiet: any = {
    info() {},
    error() {},
    warn() {},
    forSession() {
        return quiet
    },
}
const config = () => ({ ...deepCloneConfig(defaultConfig), debug: false })
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const errno = (code: string) => Object.assign(new Error(`injected ${code}`), { code })
const gate = () => {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
        resolve = done
    })
    return { promise, resolve }
}

afterEach(() => {
    mock.restoreAll()
    syncBuiltinESMExports()
    __resetLogSweepForTests()
})

async function root() {
    const path = await fsp.mkdtemp(join(tmpdir(), "c79-"))
    await fsp.mkdir(join(path, "context"))
    await fsp.mkdir(join(path, "staging"))
    return path
}

async function context(
    path: string,
    quarantine?: maintenance.QuarantineRegistry,
): Promise<ReconcileContext> {
    return {
        logRoot: path,
        contextDirectory: join(path, "context"),
        stagingRoot: join(path, "staging"),
        retainDays: 45,
        now: NOW,
        quarantine: quarantine ?? (await maintenance.QuarantineRegistry.load(path)),
        logger: quiet,
        reportFailure() {},
        async beat() {},
        sameAttemptArchives: new Set(),
    }
}

async function staged(path: string, content = "a") {
    const directory = await maintenance.createGenerationStagingDirectory(path, "ses_c79")
    for (const key of KEYS) await fsp.writeFile(join(directory, `${key}.json`), content.repeat(4))
    return directory
}

async function fixture() {
    const path = await root()
    const directory = await staged(path)
    const published = await maintenance.archiveDetachedGeneration({
        logRoot: path,
        contextDirectory: join(path, "context"),
        stagingDirectory: directory,
        sessionId: "ses_c79",
        logger: quiet,
    })
    if (published.status === "failed") assert.fail(published.error)
    return {
        path,
        directory,
        published,
        generation: published.archiveName.replace(/\.icmsnap$/, ""),
    }
}

function record(
    q: maintenance.QuarantineRegistry,
    generation: string,
    reasonCode: any,
    reason = "injected observation",
) {
    q.record({
        generation,
        sessionId: "ses_c79",
        firstKey: KEYS[0],
        lastKey: KEYS[1],
        location: "live-directory",
        bytes: 0,
        ageDays: 1,
        at: NOW,
        reasonCode,
        reason,
    })
}

async function mockBuiltin<T>(
    object: any,
    key: string,
    replacement: any,
    run: () => Promise<T>,
): Promise<T> {
    const spy = mock.method(object, key, replacement)
    syncBuiltinESMExports()
    try {
        return await run()
    } finally {
        spy.mock.restore()
        syncBuiltinESMExports()
    }
}

function failedStream(code = "EPERM") {
    const stream = new PassThrough()
    queueMicrotask(() => stream.destroy(errno(code)))
    return stream
}

describe("CP-ctx-079 C1 — host-safe reporting", () => {
    it("refuses a missing channel before any sweep write, but status remains a pure read", async () => {
        const path = await root()
        const before = await fsp.readdir(path)
        const terminal = mock.method(console, "error", () => {})
        await assert.rejects(
            maintenance.runMaintenanceSweep({
                logRoot: path,
                logger: quiet,
                retention: config().snapshotRetention,
            }),
            /host-safe failure channel/,
        )
        const refused = await handleLogSweep({
            config: config(),
            logger: quiet,
            logRoot: path,
            args: [],
        })
        assert.equal(refused.success, false)
        assert.match(refused.message, /no sweep was started/)
        const status = await handleLogSweep({
            config: config(),
            logger: quiet,
            logRoot: path,
            args: ["--status"],
        })
        assert.equal(status.success, true)
        assert.deepEqual(await fsp.readdir(path), before)
        assert.equal(terminal.mock.callCount(), 0)
    })

    it("handles SDK success, error-valued response, rejection and synchronous throw without console fallback", async () => {
        const path = await root()
        const terminal = mock.method(console, "error", () => {})
        let mode = "ok"
        const calls: any[] = []
        const reporter = createMaintenanceReporter({
            app: {
                log(input: any) {
                    calls.push(input)
                    if (mode === "throw") throw errno("EBUSY")
                    if (mode === "reject") return Promise.reject(errno("EACCES"))
                    return Promise.resolve(
                        mode === "value"
                            ? { error: { message: "host log refused", status: 503 } }
                            : { data: true },
                    )
                },
            },
        } as any)
        reporter.channel("[ICM log-maintenance] independent of debug")
        await tick()
        assert.equal(reporter.failure(), undefined)
        assert.equal(calls[0].body.service, "icm.log-maintenance")
        assert.equal(calls[0].body.level, "error")
        for (const [next, expected] of [
            ["value", /host log refused/],
            ["reject", /EACCES/],
            ["throw", /EBUSY/],
        ] as const) {
            mode = next
            reporter.channel("failure")
            await tick()
            const status = await handleLogSweep({
                config: config(),
                logger: quiet,
                args: ["--status"],
                logRoot: path,
                reportingFailure: reporter.failure,
            })
            assert.match(status.message, /Host-log delivery failed in this process/)
            assert.match(status.message, expected)
            if (next === "value") {
                assert.match(status.message, /"status":503/)
                assert.doesNotMatch(status.message, /\[object Object\]/)
            }
        }
        const circular: any = {}
        circular.self = circular
        const bad = createMaintenanceReporter({
            app: { log: async () => ({ error: circular }) },
        } as any)
        bad.channel("serialization failure")
        await tick()
        assert.match(bad.failure()!, /could not be serialized/)
        assert.equal(terminal.mock.callCount(), 0)
    })

    it("wires the actual IPC/on-demand path with debug off, no session/transcript and no terminal output", async () => {
        const own = currentLogRoot()
        assert.ok(own.available)
        await fsp.writeFile(join(own.path, ".sweep-state.json"), "not json")
        const terminal = mock.method(console, "error", () => {})
        const messages: string[] = []
        let fetched = 0
        let fetch!: (request: Request) => Promise<Response>
        const priorBun = (globalThis as any).Bun
        ;(globalThis as any).Bun = {
            serve(options: any) {
                fetch = options.fetch
                return { port: 9999, stop() {}, unref() {} }
            },
        }
        try {
            const server = createIcmIpcServer({
                sessions: new Map(),
                config: config(),
                logger: quiet,
                client: {
                    app: {
                        log: async (input: any) => {
                            messages.push(input.body.message)
                            return { data: true }
                        },
                    },
                    session: {
                        async messages() {
                            fetched += 1
                            throw new Error("not allowed")
                        },
                    },
                },
            })
            const reply = await fetch(
                new Request("http://127.0.0.1:9999/command", {
                    method: "POST",
                    headers: { authorization: `Bearer ${server.token}` },
                    body: JSON.stringify({
                        command: "log-sweep",
                        args: [],
                        sessionId: "ses_unknown",
                    }),
                }),
            )
            const result: any = await reply.json()
            assert.equal(result.success, true, result.message)
            await tick()
            assert.equal(terminal.mock.callCount(), 0)
            assert.ok(messages.some((line) => /failure\(s\) this sweep/.test(line)))
            assert.equal(fetched, 0)
            assert.doesNotMatch(result.message, /stderr/)
        } finally {
            ;(globalThis as any).Bun = priorBun
        }
    })

    it("wires the real automatic initializer with debug off; the sweep completes without console output", async () => {
        const own = currentLogRoot()
        assert.ok(own.available)
        await fsp.writeFile(join(own.path, ".sweep-state.json"), "not json")
        const project = await fsp.mkdtemp(join(tmpdir(), "p79-"))
        await fsp.mkdir(join(project, ".opencode"))
        const configDirectory = join(process.env.XDG_CONFIG_HOME!, "opencode")
        await fsp.mkdir(configDirectory, { recursive: true })
        await fsp.writeFile(
            join(configDirectory, "icm.jsonc"),
            JSON.stringify({ debug: false, snapshots: "all" }),
        )
        const seen = gate()
        const messages: string[] = []
        const terminal = mock.method(console, "error", (line: unknown) => {
            if (/failure\(s\) this sweep/.test(String(line))) seen.resolve()
        })
        const priorBun = (globalThis as any).Bun
        ;(globalThis as any).Bun = { serve: () => ({ port: 9999, stop() {}, unref() {} }) }
        let timer: NodeJS.Timeout | undefined
        try {
            const plugin = (await import("../index.js")).default
            await plugin({
                directory: project,
                worktree: project,
                client: {
                    app: {
                        log: async (input: any) => {
                            messages.push(input.body.message)
                            if (/failure\(s\) this sweep/.test(input.body.message)) seen.resolve()
                            return { data: true }
                        },
                    },
                    tui: { showToast: async () => {} },
                    session: {},
                },
            } as any)
            await Promise.race([
                seen.promise,
                new Promise((_, reject) => {
                    timer = setTimeout(
                        () => reject(new Error("automatic sweep did not report")),
                        5000,
                    )
                }),
            ])
            const saved = JSON.parse(
                await fsp.readFile(join(own.path, ".sweep-state.json"), "utf8"),
            )
            assert.ok(saved.lastCompletedAt)
            assert.equal(terminal.mock.callCount(), 0)
            assert.ok(messages.some((line) => /sweep state could not be read/.test(line)))
        } finally {
            clearTimeout(timer)
            ;(globalThis as any).Bun = priorBun
        }
    })
})

describe("CP-ctx-079 C2/C3 — provenance and verified peer completion", () => {
    it("admits two contenders on one stale owner; an EPERM-before-absence observation self-heals after a peer reap", async () => {
        const f = await fixture()
        await fsp.writeFile(
            maintenance.sweepLockPath(f.path),
            JSON.stringify({
                pid: 123,
                host: "test",
                startedAt: "2026-07-01T00:00:00.000Z",
                heartbeatAt: "2026-07-01T00:00:00.000Z",
                phase: "checking",
            }),
        )
        const readA = gate(),
            readB = gate(),
            allowA = gate(),
            allowB = gate()
        const acquire = (read: ReturnType<typeof gate>, allow: ReturnType<typeof gate>) =>
            maintenance.acquireSweepLock({
                logRoot: f.path,
                sweepIntervalHours: 0,
                clock: () => NOW,
                scheduleHeartbeat: false,
                hooks: {
                    beforeStaleUnlink: async () => {
                        read.resolve()
                        await allow.promise
                    },
                },
            })
        const a = acquire(readA, allowA),
            b = acquire(readB, allowB)
        await Promise.all([readA.promise, readB.promise])
        allowA.resolve()
        const lockA = await a
        assert.equal(lockA.status, "acquired")
        allowB.resolve()
        const lockB = await b
        assert.equal(lockB.status, "acquired", "B acts on its stale read and removes A's lock")
        try {
            const qA = await maintenance.QuarantineRegistry.load(f.path)
            const original = fs.createReadStream
            const target = join(f.directory, `${KEYS[0]}.json`)
            let faulted = 0
            await mockBuiltin(
                fs,
                "createReadStream",
                (path: any, ...args: any[]) => {
                    if (String(path) === target) {
                        faulted += 1
                        return failedStream()
                    }
                    return (original as any)(path, ...args)
                },
                async () => {
                    const result = await reconcileCorpus(await context(f.path, qA))
                    assert.equal(result.reaped, 0)
                    assert.equal(qA.list()[0].reasonCode, "io-failure")
                    assert.doesNotMatch(qA.list()[0].reason, /diverge/)
                    assert.ok(
                        fs.existsSync(target),
                        "unreadable is not absent and never licenses removal",
                    )
                },
            )
            assert.equal(faulted, 1, "the real original-read path was exercised")
            await qA.save(f.path)
            const peer = await context(f.path)
            assert.equal((await reconcileCorpus(peer)).reaped, 1)
            await peer.quarantine.save(f.path)
            assert.equal(fs.existsSync(f.directory), false)
            // A late stale-map write is still possible; this is the accepted residual.
            record(qA, f.generation, "io-failure", "late stale observation")
            await qA.save(f.path)
            assert.equal((await maintenance.QuarantineRegistry.load(f.path)).size, 1)
            const next = await context(f.path)
            const complete = await reconcileCorpus(next)
            assert.equal(next.quarantine.size, 0)
            assert.equal(complete.reaped, 0, "peer completion is not a fictitious reap")
            assert.ok(complete.outcomes.some((outcome) => outcome.resolution === "complete"))
            await next.quarantine.save(f.path)
            assert.equal((await maintenance.QuarantineRegistry.load(f.path)).size, 0)
            await maintenance.verifySnapshotArchive(f.published.finalPath, f.published.manifest)
            assert.ok(fs.existsSync(f.published.recoveryPath))
        } finally {
            if (lockA.status === "acquired") await lockA.lock.release()
            if (lockB.status === "acquired") await lockB.lock.release()
        }
    })

    it("recognizes only complete generated all-unreadable legacy grammar", () => {
        const q = new maintenance.QuarantineRegistry()
        const prefix = "surviving original(s) diverge from the archived frame of the same name — "
        const member = (key: string) => `${key}.json: unreadable (injected EPERM)`
        const cases: [string, string, boolean][] = [
            ["malformed-staging-entry", `1 ${prefix}${member(KEYS[0])}`, true],
            ["malformed-staging-entry", `2 ${prefix}${member(KEYS[0])}; ${member(KEYS[1])}`, true],
            ["malformed-staging-entry", `2 ${prefix}${member(KEYS[0])}`, false],
            ["malformed-staging-entry", `2 ${prefix}${member(KEYS[0])}; ${member(KEYS[0])}`, false],
            [
                "malformed-staging-entry",
                `2 ${prefix}${member(KEYS[0])}; ${KEYS[1]}.json: staging holds 4B/ffff but the archived frame is 4B/aaaa`,
                false,
            ],
            ["malformed-staging-entry", `1 ${prefix}bad.json: unreadable (EPERM)`, false],
            [
                "malformed-staging-entry",
                "EPERM somewhere; unreadable (not generated grammar)",
                false,
            ],
            ["archive-identity-collision", `1 ${prefix}${member(KEYS[0])}`, false],
        ]
        for (const [kind, reason, expected] of cases) {
            const generation = `case-${q.size}`
            record(q, generation, kind, reason)
            assert.equal(q.isRetryable(generation), expected, reason)
        }
    })

    it("verifies the full payload before clearing a legacy row-2 observation; corruption instead stays held", async () => {
        for (const corrupt of [false, true]) {
            const f = await fixture()
            await reconcileCorpus(await context(f.path))
            const q = new maintenance.QuarantineRegistry()
            record(
                q,
                f.generation,
                "malformed-staging-entry",
                `1 surviving original(s) diverge from the archived frame of the same name — ${KEYS[0]}.json: unreadable (EPERM)`,
            )
            if (corrupt) {
                const bytes = await fsp.readFile(f.published.finalPath)
                bytes[bytes.length - 1] ^= 0xff
                await fsp.writeFile(f.published.finalPath, bytes)
            }
            const result = await reconcileCorpus(await context(f.path, q))
            assert.equal(q.size, corrupt ? 1 : 0)
            assert.equal(result.reaped, 0)
            if (corrupt) assert.equal(q.list()[0].reasonCode, "archive-identity-collision")
        }
    })

    it("keeps genuine and unknown row-2 holds; a later I/O failure cannot downgrade them", async () => {
        const f = await fixture()
        await reconcileCorpus(await context(f.path))
        for (const kind of [
            "malformed-staging-entry",
            "archive-identity-collision",
            "future-unknown-reason",
        ]) {
            const q = new maintenance.QuarantineRegistry()
            record(q, f.generation, kind, "a measured contradiction or unknown observation")
            record(q, f.generation, "io-failure", "later unreadable")
            await reconcileCorpus(await context(f.path, q))
            assert.equal(q.size, 1)
            assert.equal(q.list()[0].reasonCode, kind)
        }
    })

    it("requires a verified recovery pair; a failed repair stays held until a later successful proof", async () => {
        const f = await fixture()
        await reconcileCorpus(await context(f.path))
        await fsp.unlink(f.published.recoveryPath)
        const q = new maintenance.QuarantineRegistry()
        record(q, f.generation, "io-failure")
        const original = fsp.link
        await mockBuiltin(
            fs.promises,
            "link",
            async (from: any, to: any) => {
                if (String(to) === f.published.recoveryPath) throw errno("EPERM")
                return original(from, to)
            },
            async () => {
                await reconcileCorpus(await context(f.path, q))
                assert.equal(q.size, 1)
                assert.equal(fs.existsSync(f.published.recoveryPath), false)
            },
        )
        await reconcileCorpus(await context(f.path, q))
        assert.equal(q.size, 0)
        const a = maintenance.identityFromStats(
            await fsp.stat(f.published.finalPath, { bigint: true }),
        )
        const b = maintenance.identityFromStats(
            await fsp.stat(f.published.recoveryPath, { bigint: true }),
        )
        assert.equal(maintenance.sameIncarnation(a, b), true)
    })

    it("a final replaced after payload verification cannot borrow the old incarnation's completion proof", async () => {
        const f = await fixture()
        await reconcileCorpus(await context(f.path))
        const q = new maintenance.QuarantineRegistry()
        record(q, f.generation, "io-failure")
        const bytes = await fsp.readFile(f.published.finalPath)
        const ctx = await context(f.path, q)
        let replaced = 0
        ctx.verifier = {
            createDecompressor() {
                const stream = createBrotliDecompress()
                stream.once("end", () => {
                    fs.renameSync(f.published.finalPath, `${f.published.finalPath}.old`)
                    fs.writeFileSync(f.published.finalPath, bytes)
                    replaced += 1
                })
                return stream
            },
        }
        await reconcileCorpus(ctx)
        assert.equal(replaced, 1)
        assert.equal(q.size, 1)
    })

    it("I/O refusal when republishing a recovery name remains retryable and later completes", async () => {
        const f = await fixture()
        await reconcileCorpus(await context(f.path))
        await fsp.unlink(f.published.finalPath)
        const ctx = await context(f.path)
        const original = fsp.link
        await mockBuiltin(
            fs.promises,
            "link",
            async (from: any, to: any) => {
                if (String(to) === f.published.finalPath) throw errno("EACCES")
                return original(from, to)
            },
            async () => {
                await reconcileCorpus(ctx)
                assert.equal(ctx.quarantine.list()[0].reasonCode, "io-failure")
            },
        )
        await reconcileCorpus(ctx)
        assert.equal(ctx.quarantine.size, 0)
        assert.ok(fs.existsSync(f.published.finalPath))
    })

    it("a real same-name/same-size digest mismatch survives a lost registry entry; survivor expiry guards stand independently", async () => {
        const f = await fixture()
        await reconcileCorpus(await context(f.path))
        const divergent = await staged(f.path, "b")
        const ctx = await context(f.path)
        const result = await reconcileCorpus(ctx)
        assert.equal(result.reaped, 0)
        assert.equal(ctx.quarantine.list()[0].reasonCode, "malformed-staging-entry")
        assert.match(ctx.quarantine.list()[0].reason, /staging holds 4B/)
        for (const key of KEYS)
            assert.equal(await fsp.readFile(join(divergent, `${key}.json`), "utf8"), "bbbb")
        const dates = Array.from({ length: 47 }, (_, i) =>
            new Date(Date.UTC(2026, 6, 1 + i)).toISOString().slice(0, 10),
        )
        const activity = {
            activityDay: dates.length,
            floorDay: 1,
            lastObservedDate: dates.at(-1)!,
            log: dates.map((date, i) => ({ date, day: i + 1 })),
        }
        assert.deepEqual(
            maintenance.resolveActivityAge(
                maintenance.foldActiveDates(activity, [], 45)!,
                KEYS[1].slice(0, 10),
            ),
            {
                status: "resolved",
                activityAge: 46,
            },
        )
        await fsp.writeFile(join(f.path, ".sweep-state.json"), JSON.stringify({ activity }))
        const lost = mock.method(maintenance.QuarantineRegistry.prototype, "record", () => {})
        try {
            const swept = await maintenance.runMaintenanceSweep({
                logRoot: f.path,
                logger: quiet,
                clock: () => NOW,
                channel() {},
                scheduleHeartbeat: false,
                retention: {
                    plainDays: 14,
                    retainDays: 45,
                    sweepIntervalHours: 0,
                    sessionCapGiB: 0,
                },
            })
            assert.equal(swept.quarantined, 0, "the fixture actually removes registry protection")
            assert.equal(
                swept.expired,
                0,
                "staged manifest members veto otherwise age-eligible expiry",
            )
            assert.ok(fs.existsSync(f.published.finalPath))
            assert.ok(fs.existsSync(join(divergent, `${KEYS[0]}.json`)))
        } finally {
            lost.mock.restore()
        }
        const next = await context(f.path)
        await reconcileCorpus(next)
        assert.equal(
            next.quarantine.list()[0].reasonCode,
            "malformed-staging-entry",
            "the recovery join re-derives the contradiction",
        )
    })

    it("preserves I/O provenance through decoder wrapping, writer verification and existing-candidate checks", async () => {
        const f = await fixture()
        const original = fs.createReadStream
        await mockBuiltin(
            fs,
            "createReadStream",
            (path: any, ...args: any[]) =>
                String(path) === f.published.finalPath
                    ? failedStream("EACCES")
                    : (original as any)(path, ...args),
            async () => {
                await assert.rejects(
                    maintenance.verifySnapshotArchive(f.published.finalPath, f.published.manifest),
                    (error: any) =>
                        error instanceof maintenance.SnapshotArchiveError && isIoFailure(error),
                )
            },
        )
        for (const suffix of [".tmp", ".verified"]) {
            await mockBuiltin(
                fs,
                "createReadStream",
                (path: any, ...args: any[]) =>
                    String(path).endsWith(suffix)
                        ? failedStream()
                        : (original as any)(path, ...args),
                async () => {
                    const failed = await maintenance.archiveDetachedGeneration({
                        logRoot: f.path,
                        contextDirectory: join(f.path, "context"),
                        stagingDirectory: f.directory,
                        sessionId: "ses_c79",
                        logger: quiet,
                    })
                    assert.equal(failed.status, "failed")
                    if (failed.status === "failed") assert.equal(failed.ioFailure, true, suffix)
                },
            )
        }
        assert.equal(isIoFailure(new maintenance.SnapshotArchiveError("bad frame")), false)
        assert.equal(
            isIoFailure(Object.assign(new Error("bad Brotli"), { code: "ERR_PADDING_2" })),
            false,
        )
    })

    it("reload/merge preserves unrelated and genuine observations, but does not promise atomic map consistency", async () => {
        const path = await root()
        const a = await maintenance.QuarantineRegistry.load(path),
            b = await maintenance.QuarantineRegistry.load(path)
        record(a, "same", "io-failure")
        record(b, "other", "archive-identity-collision")
        await b.save(path)
        await a.save(path)
        assert.deepEqual(
            (await maintenance.QuarantineRegistry.load(path)).list().map((e) => e.generation),
            ["other", "same"],
        )
        const clearing = await maintenance.QuarantineRegistry.load(path)
        clearing.clear("same")
        await clearing.save(path)
        assert.deepEqual(
            (await maintenance.QuarantineRegistry.load(path)).list().map((e) => e.generation),
            ["other"],
        )
    })
})

async function dailyTarget() {
    const path = await root()
    const directory = join(path, "daily", "2026-07-01")
    await fsp.mkdir(directory, { recursive: true })
    const name = "2026-07-01_ses_leaf.log",
        target = join(directory, name)
    await fsp.writeFile(target, "preserved log\n")
    const stats = await fsp.lstat(target, { bigint: true })
    return {
        root: path,
        target: {
            directory,
            name,
            path: target,
            stem: name.slice(0, -4),
            segments: [],
            state: {
                ...maintenance.identityFromStats(stats)!,
                size: Number(stats.size),
                mtimeNs: stats.mtimeNs,
                atime: stats.atime,
                mtime: stats.mtime,
            },
        },
    }
}

describe("CP-ctx-079 C4 — confined daily-leaf races", () => {
    it("a leaf vanishing inside lstat→realpath validation is absent, not a compression failure", async () => {
        const f = await dailyTarget()
        const original = fsp.realpath
        let observed = 0
        await mockBuiltin(
            fs.promises,
            "realpath",
            async (path: any, ...args: any[]) => {
                if (String(path) === f.target.path) {
                    observed += 1
                    await fsp.unlink(f.target.path)
                }
                return (original as any)(path, ...args)
            },
            async () =>
                assert.deepEqual(await maintenance.compressDailyLog(f.root, f.target), {
                    status: "absent",
                }),
        )
        assert.equal(observed, 1)
    })

    it("a missing parent/root is not a benign missing leaf", async () => {
        const f = await dailyTarget()
        const original = fsp.realpath
        await mockBuiltin(
            fs.promises,
            "realpath",
            async (path: any, ...args: any[]) => {
                if (String(path) === f.target.path) {
                    await fsp.unlink(f.target.path)
                    await fsp.rmdir(f.target.directory)
                }
                return (original as any)(path, ...args)
            },
            async () =>
                assert.rejects(maintenance.compressDailyLog(f.root, f.target), { code: "ENOENT" }),
        )
        await assert.rejects(maintenance.compressDailyLog(join(f.root, "missing-root"), f.target), {
            code: "ENOENT",
        })
    })

    it("reappearance, EPERM and different resolution remain failures", async () => {
        const f = await dailyTarget()
        const original = fsp.realpath
        await mockBuiltin(
            fs.promises,
            "realpath",
            async (path: any, ...args: any[]) => {
                if (String(path) === f.target.path) return `${f.target.path}.elsewhere`
                return (original as any)(path, ...args)
            },
            async () =>
                assert.rejects(
                    maintenance.compressDailyLog(f.root, f.target),
                    (error: any) =>
                        error.message.includes(`expected ${f.target.path}`) &&
                        error.message.includes(`resolved ${f.target.path}.elsewhere`),
                ),
        )
        const lstat = fsp.lstat
        await mockBuiltin(
            fs.promises,
            "lstat",
            async (path: any, ...args: any[]) => {
                if (String(path) === f.target.path) throw errno("EPERM")
                return (lstat as any)(path, ...args)
            },
            async () =>
                assert.rejects(maintenance.compressDailyLog(f.root, f.target), { code: "EPERM" }),
        )
        let vanished = false
        await mockBuiltin(
            fs.promises,
            "realpath",
            async (path: any, ...args: any[]) => {
                if (String(path) === f.target.path && !vanished) {
                    vanished = true
                    await fsp.unlink(f.target.path)
                    throw errno("ENOENT")
                }
                if (
                    String(path) === f.target.directory &&
                    vanished &&
                    !fs.existsSync(f.target.path)
                )
                    await fsp.writeFile(f.target.path, "replacement")
                return (original as any)(path, ...args)
            },
            async () =>
                assert.rejects(maintenance.compressDailyLog(f.root, f.target), { code: "ENOENT" }),
        )
        assert.equal(await fsp.readFile(f.target.path, "utf8"), "replacement")
    })

    it("final-unlink disappearance is benign only on the already verified gzip path", async () => {
        const f = await dailyTarget()
        const original = fsp.unlink
        let removed = 0
        await mockBuiltin(
            fs.promises,
            "unlink",
            async (path: any) => {
                if (String(path) === f.target.path) {
                    removed += 1
                    await original(path)
                    throw errno("ENOENT")
                }
                return original(path)
            },
            async () =>
                assert.deepEqual(await maintenance.compressDailyLog(f.root, f.target), {
                    status: "absent",
                }),
        )
        assert.equal(removed, 1)
        const gz = (await fsp.readdir(f.target.directory)).find((name) => name.endsWith(".log.gz"))!
        assert.equal(
            gunzipSync(await fsp.readFile(join(f.target.directory, gz))).toString(),
            "preserved log\n",
        )
    })
})

describe("CP-ctx-079 C5 — truthful recorded status and reader", () => {
    for (const [pin, overlay, producer, env] of [
        [
            "a69608d2a80152a20810079a74a2218d81dd64d6",
            "cp054-source-overlay.mjs",
            "cp054-v6-producer.ts",
            { CP054_TEST_OVERLAY: "v6" },
        ],
        [
            "aa4b993957c07a62a20b4212595a21808f4e6a87",
            "cp058-bound-v6-overlay.mjs",
            "cp058-bound-v6-producer.ts",
            { CP058_BOUND_V6_OVERLAY: "1" },
        ],
    ] as const) {
        it(`historical ${pin.slice(0, 7)} admits unused reader-text drift but refuses an actual drifted reader dependency`, () => {
            const cwd = fileURLToPath(new URL("../", import.meta.url))
            const drift = spawnSync(
                "git",
                ["diff", "--quiet", pin, "--", "scripts/templates/archive-reader"],
                { cwd },
            )
            assert.equal(
                drift.status,
                1,
                "PREMISE: CP079 changed the reader templates, not the generator",
            )
            for (const forceReader of [false, true]) {
                const script =
                    `process.argv[2] = "removed"; await import("./tests/${producer}");` +
                    (forceReader
                        ? ' await import("./lib/log-maintenance/_codegen/reader.generated.ts");'
                        : "")
                const child = spawnSync(
                    process.execPath,
                    [
                        "--import",
                        "tsx",
                        "--import",
                        "./tests/xdg-isolate.mjs",
                        "--import",
                        `./tests/${overlay}`,
                        "--input-type=module",
                        "--eval",
                        script,
                    ],
                    {
                        cwd,
                        env: { ...process.env, ...env },
                        encoding: "utf8",
                        maxBuffer: 8 * 1024 * 1024,
                    },
                )
                if (forceReader) {
                    assert.notEqual(child.status, 0)
                    assert.match(child.stderr, /refused drifted reader dependency/)
                } else {
                    assert.equal(child.status, 0, child.stderr)
                    assert.match(
                        child.stderr,
                        /[1-9]\d* (?:pinned )?source module\(s\), 0 new-at-pin/,
                    )
                }
            }
        })
    }

    it("reader observations never assert current unarchived/raw-retained state or verified payloads", async () => {
        const reader = fileURLToPath(
            new URL("../scripts/templates/archive-reader/read-archive.mjs", import.meta.url),
        )
        for (const state of ["both", "archive-only", "raw-only", "unknown"]) {
            const f = await fixture()
            const q = new maintenance.QuarantineRegistry()
            record(q, f.generation, "io-failure")
            await q.save(f.path)
            if (state === "archive-only") await reconcileCorpus(await context(f.path))
            if (state === "raw-only" || state === "unknown") {
                await fsp.unlink(f.published.finalPath)
                await fsp.unlink(f.published.recoveryPath)
            }
            if (state === "unknown") {
                const data = JSON.parse(
                    await fsp.readFile(join(f.path, ".quarantine.json"), "utf8"),
                )
                data.entries[0].location = join(f.path, "not-observed")
                await fsp.writeFile(join(f.path, ".quarantine.json"), JSON.stringify(data))
            }
            const output = execFileSync(
                process.execPath,
                [reader, "sessions", "--root", join(f.path, "context"), "--since", "2026-10-27"],
                { encoding: "utf8" },
            )
            assert.match(
                output,
                /0 archived session\(s\)/,
                "the date filter excludes the archive population",
            )
            assert.match(
                output,
                /1 quarantined generation\(s\)/,
                "quarantine observations remain unfiltered",
            )
            assert.match(
                output,
                /do not by themselves establish current raw-file presence or absence of an archive/,
            )
            assert.match(output, /does not verify archive payloads/)
            assert.doesNotMatch(output, /NOT archived|are retained on disk|never deleted/)
        }
    })

    it("warning and saved status do not imply consistent growth or a fresh census", async () => {
        const path = await root()
        const q = new maintenance.QuarantineRegistry()
        record(q, "generation", "io-failure")
        assert.doesNotMatch(q.warning()!, /ESCALATING|grew from|originals are retained/)
        assert.match(q.warning()!, /log-sweep --status/)
        await fsp.writeFile(
            join(path, ".sweep-state.json"),
            JSON.stringify({ lastCompletedAt: NOW.toISOString() }),
        )
        const status = await handleLogSweep({
            config: config(),
            logger: quiet,
            args: ["--status"],
            logRoot: path,
        })
        assert.match(status.message, /observations, not a current raw-file census/)
    })
})
