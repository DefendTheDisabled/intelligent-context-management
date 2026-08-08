import { after, before, describe, it, mock } from "node:test"
import assert from "node:assert/strict"
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs"
import { mkdir, open, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { brotliCompressSync } from "node:zlib"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const TEST_ROOT = mkdtempSync(join(tmpdir(), "icm-snapshot-logging-"))
const TEST_CONFIG_HOME = join(TEST_ROOT, "xdg-config")
const TEST_CONFIG_DIR = join(TEST_ROOT, "config-dir")
const GLOBAL_CONFIG_FILE = join(TEST_CONFIG_HOME, "opencode", "icm.jsonc")
const CONFIG_DIR_FILE = join(TEST_CONFIG_DIR, "icm.jsonc")
const originalConfigHome = process.env.XDG_CONFIG_HOME
const originalConfigDir = process.env.OPENCODE_CONFIG_DIR

let configApi: typeof import("../lib/config.js")
let loggerApi: typeof import("../lib/logger.js")
let hooksApi: typeof import("../lib/hooks.js")
let stateApi: typeof import("../lib/state/state.js")
let logPathsApi: typeof import("../lib/log-paths.js")
let projectCounter = 0

before(async () => {
    process.env.XDG_CONFIG_HOME = TEST_CONFIG_HOME
    process.env.OPENCODE_CONFIG_DIR = TEST_CONFIG_DIR
    mkdirSync(join(TEST_CONFIG_HOME, "opencode"), { recursive: true })
    mkdirSync(TEST_CONFIG_DIR, { recursive: true })
    configApi = await import("../lib/config.js")
    loggerApi = await import("../lib/logger.js")
    hooksApi = await import("../lib/hooks.js")
    stateApi = await import("../lib/state/state.js")
    logPathsApi = await import("../lib/log-paths.js")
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

function dailyLogPath(date: string, sessionId: string): string {
    return join(
        TEST_CONFIG_HOME,
        "opencode",
        "logs",
        "icm",
        "daily",
        date,
        `${date}_${sessionId}.log`,
    )
}

function contextSessionDir(sessionId: string): string {
    return join(TEST_CONFIG_HOME, "opencode", "logs", "icm", "context", sessionId)
}

function sampleMessages(): any[] {
    return [
        {
            info: {
                id: "message-id",
                sessionID: "session-id",
                role: "user",
                time: { created: 1 },
            },
            parts: [{ type: "text", text: "snapshot body" }],
        },
    ]
}

describe("CP-044 step 2 — independent snapshot gate", () => {
    it("T-1: snapshots off suppresses snapshots without changing enabled daily-log bytes", async () => {
        loggerApi.__resetSessionLogState()
        const date = "2026-08-08"
        mock.timers.enable({
            apis: ["Date"],
            now: new Date(`${date}T12:34:56.789Z`).getTime(),
        })
        try {
            const off = new loggerApi.Logger(true, "off").forSession("ses_t1_off")
            const all = new loggerApi.Logger(true, "all").forSession("ses_t1_all")
            off.info("byte-identical daily line")
            all.info("byte-identical daily line")
            await off.saveContext("ses_t1_off", sampleMessages())
            await all.saveContext("ses_t1_all", sampleMessages())
        } finally {
            mock.timers.reset()
        }
        await loggerApi.flushLogs()

        assert.equal(
            readFileSync(dailyLogPath(date, "ses_t1_off"), "utf8"),
            readFileSync(dailyLogPath(date, "ses_t1_all"), "utf8"),
            "snapshot mode does not alter daily-log content",
        )
        assert.equal(existsSync(contextSessionDir("ses_t1_off")), false)
        assert.equal(existsSync(contextSessionDir("ses_t1_all")), true)
    })

    it("T-2: one-argument Logger(false) disables both daily and snapshot streams", async () => {
        loggerApi.__resetSessionLogState()
        const logger = new loggerApi.Logger(false).forSession("ses_t2")
        logger.info("must not be written")
        await logger.saveContext("ses_t2", sampleMessages())
        await loggerApi.flushLogs()

        assert.equal(logger.enabled, false)
        assert.equal(logger.snapshotMode, "off")
        assert.equal(existsSync(contextSessionDir("ses_t2")), false)
        assert.equal(
            existsSync(dailyLogPath(new Date().toISOString().slice(0, 10), "ses_t2")),
            false,
        )
    })

    it("T-3: debug false with snapshots all writes snapshots but no daily log", async () => {
        loggerApi.__resetSessionLogState()
        const logger = new loggerApi.Logger(false, "all").forSession("ses_t3")
        logger.info("daily stream stays disabled")
        await logger.saveContext("ses_t3", sampleMessages())
        await loggerApi.flushLogs()

        assert.equal(existsSync(contextSessionDir("ses_t3")), true)
        assert.equal(
            existsSync(dailyLogPath(new Date().toISOString().slice(0, 10), "ses_t3")),
            false,
        )
    })

    it("C-23: management-mode decision table samples every tracked event before insertion", () => {
        const decide = (
            mutate?: (state: ReturnType<typeof stateApi.createSessionState>) => void,
        ) => {
            const state = stateApi.createSessionState()
            mutate?.(state)
            return hooksApi.shouldSaveContextSnapshot("management", state)
        }

        assert.equal(
            hooksApi.shouldSaveContextSnapshot("off", stateApi.createSessionState()),
            false,
        )
        assert.equal(hooksApi.shouldSaveContextSnapshot("all", stateApi.createSessionState()), true)
        assert.equal(decide(), false)
        assert.equal(
            decide((state) => {
                state.contextAwareness.managementPhaseActive = true
            }),
            true,
        )
        assert.equal(
            decide((state) => {
                state.managementPhaseEntryThisStep = true
            }),
            true,
        )
        assert.equal(
            decide((state) => {
                state.assessmentCheckpointActive = true
            }),
            true,
        )
        assert.equal(
            decide((state) => {
                state.assessmentCompletePending = true
            }),
            true,
            "the closure step is retained before insertion consumes its pending notice",
        )
        assert.equal(
            decide((state) => {
                state.overflowEventThisStep = true
            }),
            true,
        )
    })
})

interface SnapshotGrammarCase {
    name: string
    accepted: boolean
    key?: string
    sortOrder?: number
}

interface ArchiveGrammarCase {
    name: string
    accepted: boolean
    sessionId?: string
    firstKey?: string
    lastKey?: string
}

const grammarFixturePath = fileURLToPath(
    new URL("./fixtures/snapshot-name-grammar.json", import.meta.url),
)

describe("CP-044 step 3 — atomic publication and shared name grammar", () => {
    it("T-57 negative: direct-to-final producer permits post-detach open-handle mutation", async () => {
        const dir = join(TEST_ROOT, "t57-old-producer")
        await mkdir(dir, { recursive: true })
        const key = "2026-08-08T01-02-03-004Z"
        const finalPath = join(dir, `${key}.json`)
        const detachedPath = join(dir, `${key}.detached`)
        const handle = await open(finalPath, "w")

        try {
            await handle.writeFile("bytes-at-detach")
            assert.equal(
                logPathsApi.parseSnapshotName(`${key}.json`),
                key,
                "the old producer exposes a selectable final while its handle is open",
            )
            await rename(finalPath, detachedPath)
            await handle.write("-late-write")
        } finally {
            await handle.close()
        }

        assert.equal(
            await readFile(detachedPath, "utf8"),
            "bytes-at-detach-late-write",
            "negative control: detach did not revoke the old producer's open handle",
        )
    })

    it("T-59: link publication skips EEXIST without overwrite; rename negative control overwrites", async () => {
        loggerApi.__resetSessionLogState()
        const sessionId = "ses_t59"
        const date = new Date("2026-08-08T02:03:04.005Z")
        const key = logPathsApi.formatSnapshotKey(date)
        const contextDir = contextSessionDir(sessionId)
        const finalPath = join(contextDir, `${key}.json`)
        const captured: string[] = []
        const originalError = console.error

        mock.timers.enable({ apis: ["Date"], now: date.getTime() })
        console.error = (...args: unknown[]) => {
            captured.push(args.map(String).join(" "))
        }
        try {
            const first = new loggerApi.Logger(false, "all")
            const second = new loggerApi.Logger(false, "all")
            await first.saveContext(sessionId, [
                { info: { role: "user" }, parts: [{ type: "text", text: "first snapshot" }] },
            ])
            const firstBytes = await readFile(finalPath)
            await second.saveContext(sessionId, [
                { info: { role: "user" }, parts: [{ type: "text", text: "second snapshot" }] },
            ])

            assert.deepEqual(await readFile(finalPath), firstBytes, "first-published bytes survive")
        } finally {
            console.error = originalError
            mock.timers.reset()
        }

        const names = await readdir(contextDir)
        assert.deepEqual(names, [`${key}.json`], "EEXIST skip leaves one final and no .part")
        assert.equal(
            captured.filter((line) => line.includes("snapshot publication skipped")).length,
            1,
            "the collision is reported once",
        )

        const negativeDir = join(TEST_ROOT, "t59-rename-negative")
        await mkdir(negativeDir, { recursive: true })
        const negativeFinal = join(negativeDir, `${key}.json`)
        const negativePart = join(negativeDir, `${key}.negative.part`)
        await writeFile(negativeFinal, "first-published")
        await writeFile(negativePart, "second-published")
        await rename(negativePart, negativeFinal)
        assert.equal(
            await readFile(negativeFinal, "utf8"),
            "second-published",
            "negative control: rename silently destroys the first snapshot",
        )
        assert.equal(existsSync(negativePart), false)
    })

    it("T-60: shared fixture pins the one snapshot form, lexical order, and archive exclusions", () => {
        const fixture = JSON.parse(readFileSync(grammarFixturePath, "utf8")) as {
            snapshotNames: SnapshotGrammarCase[]
            archiveNames: ArchiveGrammarCase[]
        }

        for (const testCase of fixture.snapshotNames) {
            const key = logPathsApi.parseSnapshotName(testCase.name)
            assert.equal(key !== null, testCase.accepted, testCase.name)
            if (testCase.accepted) assert.equal(key, testCase.key, testCase.name)
        }

        const ordered = fixture.snapshotNames
            .filter((testCase) => testCase.accepted)
            .map((testCase) => ({
                name: testCase.name,
                key: logPathsApi.parseSnapshotName(testCase.name)!,
                sortOrder: testCase.sortOrder!,
            }))
            .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
        assert.deepEqual(
            ordered.map((testCase) => testCase.sortOrder),
            [1, 2, 3, 4, 5],
            "plain lexical key comparison is chronological, including same-second neighbours",
        )

        for (const testCase of fixture.archiveNames) {
            const parsed = logPathsApi.parseArchiveName(testCase.name)
            assert.equal(parsed !== null, testCase.accepted, testCase.name)
            if (testCase.accepted) {
                assert.deepEqual(parsed, {
                    sessionId: testCase.sessionId,
                    firstKey: testCase.firstKey,
                    lastKey: testCase.lastKey,
                })
            }
        }

        const generated = logPathsApi.createSnapshotPublicationNames(
            new Date("2026-08-08T12:34:56.789Z"),
        )
        assert.equal(generated.finalName, "2026-08-08T12-34-56-789Z.json")
        assert.equal(logPathsApi.parseSnapshotName(generated.finalName), generated.key)
        assert.equal(logPathsApi.parseSnapshotName(generated.partName), null)
    })
})

describe("CP-044 step 4 — canonical log-root resolution", () => {
    it("T-56 Logger half: create then realpath, reject linked components, and retain one root", async () => {
        const priorConfigHome = process.env.XDG_CONFIG_HOME
        const freshHome = join(TEST_ROOT, "t56-fresh-home")
        const alternateHome = join(TEST_ROOT, "t56-alternate-home")
        const expectedRoot = join(freshHome, "opencode", "logs", "icm")

        try {
            await mkdir(freshHome, { recursive: true })
            process.env.XDG_CONFIG_HOME = freshHome
            assert.equal(existsSync(expectedRoot), false, "fixture starts without the log root")

            const resolved = logPathsApi.resolveIcmLogRoot()
            assert.equal(existsSync(expectedRoot), true, "resolver creates the absent root")
            assert.equal(
                resolved,
                realpathSync.native(expectedRoot),
                "resolver returns the real path",
            )

            const logger = new loggerApi.Logger(false, "all")
            process.env.XDG_CONFIG_HOME = alternateHome
            await logger.forSession("ses_t56").saveContext("ses_t56", sampleMessages())

            assert.equal(
                existsSync(join(resolved, "context", "ses_t56")),
                true,
                "scoped logger stays under the base logger's resolved root",
            )
            assert.equal(
                existsSync(join(alternateHome, "opencode", "logs", "icm")),
                false,
                "forSession does not resolve or create a second root",
            )

            const realHome = join(TEST_ROOT, "t56-real-home")
            const linkedHome = join(TEST_ROOT, "t56-linked-home")
            await mkdir(realHome, { recursive: true })
            await symlink(realHome, linkedHome, process.platform === "win32" ? "junction" : "dir")
            process.env.XDG_CONFIG_HOME = linkedHome

            assert.throws(
                () => logPathsApi.resolveIcmLogRoot(),
                /refuses (?:linked|reparse-point) path component/,
            )
            assert.throws(
                () => new loggerApi.Logger(false, "all"),
                /refuses (?:linked|reparse-point) path component/,
                "Logger consumes the same rejecting resolver",
            )
        } finally {
            if (priorConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
            else process.env.XDG_CONFIG_HOME = priorConfigHome
        }
    })
})

describe("CP-044 steps 5-6 — the archive reader and its self-install", () => {
    /** Build a minimal but format-exact archive (§5.2) at a chosen version. */
    function buildArchive(sessionId: string, snapshots: [string, string][], version = 1): Buffer {
        const files = snapshots.map(([name, content]) => ({
            name,
            bytes: Buffer.byteLength(content),
            sha256: createHash("sha256").update(Buffer.from(content)).digest("hex"),
        }))
        const framed: Buffer[] = []
        for (const [name, content] of snapshots) {
            const raw = Buffer.from(content)
            const digest = createHash("sha256").update(raw).digest("hex")
            framed.push(
                Buffer.from(`\n===ICM-SNAPSHOT ${name} ${raw.length} ${digest}===\n`, "latin1"),
                raw,
            )
        }
        const manifest = createHash("sha256")
        for (const file of files) manifest.update(`${file.name}\t${file.bytes}\t${file.sha256}\n`)
        const header = Buffer.from(
            JSON.stringify({
                sessionId,
                count: files.length,
                firstKey: files[0].name.replace(/\.json$/, ""),
                lastKey: files[files.length - 1].name.replace(/\.json$/, ""),
                rawBytes: files.reduce((total, file) => total + file.bytes, 0),
                manifestSha256: manifest.digest("hex"),
                files,
            }),
            "utf8",
        )
        const prefix = Buffer.alloc(9)
        prefix.write("ICMS", 0, "latin1")
        prefix[4] = version
        prefix.writeUInt32BE(header.length, 5)
        return Buffer.concat([
            prefix,
            header,
            Buffer.from("\n#ICMPAY\n", "latin1"),
            brotliCompressSync(Buffer.concat(framed)),
        ])
    }

    it("T-15: syncFile installs when absent, skips byte-identical without writing, overwrites when different", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        const directory = join(TEST_ROOT, "t15-reader")
        const target = join(directory, "read-archive.mjs")
        await mkdir(directory, { recursive: true })

        assert.equal(await maintenance.syncFile(target, "alpha"), "installed")
        assert.equal(
            readFileSync(target, "utf8"),
            "alpha",
            "installed content matches the template",
        )

        // Byte-identical must be a true no-op: assert no write occurred at all
        // rather than merely that the content still matches.
        const beforeSkip = statSync(target).mtimeMs
        await new Promise((resolve) => setTimeout(resolve, 12))
        assert.equal(await maintenance.syncFile(target, "alpha"), "skipped")
        assert.equal(statSync(target).mtimeMs, beforeSkip, "skipped branch performs no write")

        assert.equal(await maintenance.syncFile(target, "beta"), "updated")
        assert.equal(readFileSync(target, "utf8"), "beta", "updated content matches the template")
    })

    it("T-16: three consecutive installs yield installed, skipped, skipped with exactly one write", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        const directory = join(TEST_ROOT, "t16-reader")

        const first = await maintenance.syncArchiveReaderFiles(directory)
        assert.deepEqual(
            Object.values(first).sort(),
            ["installed", "installed"],
            "both shipped files install on a fresh directory",
        )
        const reader = join(directory, "read-archive.mjs")
        const readme = join(directory, "README.md")
        assert.equal(existsSync(reader) && existsSync(readme), true)

        const written = [statSync(reader).mtimeMs, statSync(readme).mtimeMs]
        await new Promise((resolve) => setTimeout(resolve, 12))

        for (const pass of ["second", "third"]) {
            const actions = await maintenance.syncArchiveReaderFiles(directory)
            assert.deepEqual(
                Object.values(actions).sort(),
                ["skipped", "skipped"],
                `${pass} run rewrites nothing`,
            )
        }
        assert.deepEqual(
            [statSync(reader).mtimeMs, statSync(readme).mtimeMs],
            written,
            "repeated starts perform exactly one write per file",
        )
    })

    it("T-16b: a sibling NOTES.md is never read, written, or deleted", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        const directory = join(TEST_ROOT, "t16b-reader")
        await mkdir(directory, { recursive: true })
        const notes = join(directory, "NOTES.md")
        const authored = "# my notes\nlocal annotations ICM must not touch\n"
        writeFileSync(notes, authored, "utf8")
        const before = statSync(notes).mtimeMs

        await new Promise((resolve) => setTimeout(resolve, 12))
        await maintenance.syncArchiveReaderFiles(directory)
        await maintenance.syncArchiveReaderFiles(directory)

        assert.equal(readFileSync(notes, "utf8"), authored, "NOTES.md is byte-identical")
        assert.equal(statSync(notes).mtimeMs, before, "no NOTES.md write occurs")
        assert.equal(
            maintenanceTouchedNames(await readdir(directory)),
            true,
            "the installer adds only its own two files beside NOTES.md",
        )
    })

    function maintenanceTouchedNames(entries: string[]): boolean {
        return entries.sort().join(",") === "NOTES.md,README.md,read-archive.mjs"
    }

    it("T-20: a newer container version fails with a named mismatch instead of mis-parsing", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        const directory = join(TEST_ROOT, "t20-reader")
        await maintenance.syncArchiveReaderFiles(directory)
        const readerPath = join(directory, "read-archive.mjs")

        const snapshots: [string, string][] = [
            ["2026-07-02T04-11-07-882Z.json", '{"step":1}'],
            ["2026-07-02T09-48-31-104Z.json", '{"step":2}'],
        ]
        const generation = "ses_t20.2026-07-02T04-11-07-882Z__2026-07-02T09-48-31-104Z.icmsnap"
        const supported = join(directory, generation)
        const newer = join(directory, `newer-${generation}`)
        writeFileSync(supported, buildArchive("ses_t20", snapshots, 1))
        writeFileSync(newer, buildArchive("ses_t20", snapshots, 2))

        // The supported version must pass, so the guard is shown to reject on
        // version rather than on some unrelated defect in the fixture.
        const good = runReader(readerPath, ["verify", supported])
        assert.equal(good.status, 0, `supported version verifies:\n${good.output}`)

        const stale = runReader(readerPath, ["verify", newer])
        assert.notEqual(stale.status, 0, "a newer container is refused")
        assert.match(
            stale.output,
            /version mismatch: archive is version 2, this reader supports version 1/,
            "the failure names the version mismatch",
        )
        assert.match(
            stale.output,
            /Start OpenCode once with ICM enabled to refresh this reader/,
            "the failure directs the user to refresh the reader",
        )
        assert.doesNotMatch(
            stale.output,
            /"step"/,
            "the reader refuses rather than mis-parsing the payload",
        )
    })

    function runReader(readerPath: string, args: string[]): { status: number; output: string } {
        const result = spawnSync(process.execPath, [readerPath, ...args], { encoding: "utf8" })
        return {
            status: result.status ?? -1,
            output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
        }
    }

    it("C-32: the installed reader satisfies the shared name-grammar fixture", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        const directory = join(TEST_ROOT, "c32-reader")
        await maintenance.syncArchiveReaderFiles(directory)
        const grammar: any = await import(pathToFileURL(join(directory, "read-archive.mjs")).href)
        const fixture = JSON.parse(
            readFileSync(
                join(
                    fileURLToPath(new URL(".", import.meta.url)),
                    "fixtures",
                    "snapshot-name-grammar.json",
                ),
                "utf8",
            ),
        )

        for (const testCase of fixture.snapshotNames) {
            const key = grammar.snapshotKey(testCase.name)
            assert.equal(key !== null, testCase.accepted, `snapshot verdict for ${testCase.name}`)
            if (testCase.accepted) assert.equal(key, testCase.key, `key for ${testCase.name}`)
        }

        const accepted = fixture.snapshotNames.filter((c: any) => c.accepted)
        const lexical = [...accepted].sort((a: any, b: any) => (a.key < b.key ? -1 : 1))
        assert.deepEqual(
            lexical.map((c: any) => c.sortOrder),
            [...accepted.map((c: any) => c.sortOrder)].sort((a: number, b: number) => a - b),
            "plain lexical comparison of the fixed-width key is chronological order",
        )

        for (const testCase of fixture.archiveNames) {
            const parsed = grammar.parseArchiveName(testCase.name)
            assert.equal(parsed !== null, testCase.accepted, `archive verdict for ${testCase.name}`)
            if (!testCase.accepted) continue
            assert.equal(parsed.sessionId, testCase.sessionId)
            assert.equal(parsed.firstKey, testCase.firstKey)
            assert.equal(parsed.lastKey, testCase.lastKey)
        }
    })
})
