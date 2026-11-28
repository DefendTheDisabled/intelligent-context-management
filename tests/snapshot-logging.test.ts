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
import {
    link,
    lstat,
    mkdir,
    open,
    readFile,
    readdir,
    rename,
    rm,
    stat,
    symlink,
    unlink,
    utimes,
    writeFile,
} from "node:fs/promises"
import { fork, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { Transform } from "node:stream"
import { brotliCompressSync } from "node:zlib"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const TEST_ROOT = mkdtempSync(join(tmpdir(), "icm-snapshot-logging-"))
// The settings (config layering below) live under the config home; the log root (CP-ctx-100) lives
// under its own data home. Both are this file's own folders, never the process's inherited ones.
const TEST_CONFIG_HOME = join(TEST_ROOT, "xdg-config")
const TEST_DATA_HOME = join(TEST_ROOT, "xdg-data")
const TEST_CONFIG_DIR = join(TEST_ROOT, "config-dir")
const GLOBAL_CONFIG_FILE = join(TEST_CONFIG_HOME, "opencode", "icm.jsonc")
const CONFIG_DIR_FILE = join(TEST_CONFIG_DIR, "icm.jsonc")
const originalConfigHome = process.env.XDG_CONFIG_HOME
const originalDataHome = process.env.XDG_DATA_HOME
const originalConfigDir = process.env.OPENCODE_CONFIG_DIR

let configApi: typeof import("../lib/config.js")
let loggerApi: typeof import("../lib/logger.js")
let hooksApi: typeof import("../lib/hooks.js")
let stateApi: typeof import("../lib/state/state.js")
let logPathsApi: typeof import("../lib/log-paths.js")
let projectCounter = 0

before(async () => {
    process.env.XDG_CONFIG_HOME = TEST_CONFIG_HOME
    process.env.XDG_DATA_HOME = TEST_DATA_HOME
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
    if (originalDataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = originalDataHome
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
        // CP-ctx-085: the default is "off", so the config-dir arm sets a non-default value.
        assert.equal(loadLayers({}, { snapshots: "all" }).snapshots, "all")
        assert.equal(loadLayers({}, undefined, { snapshots: "management" }).snapshots, "management")
    })

    it("CP-ctx-085 T-D3: an omitted lower key inherits an opt-in; an explicit lower off overrides it", () => {
        assert.equal(loadLayers({}).snapshots, "off", "no layer sets it: the opt-in default")
        assert.equal(loadLayers({}).debug, false)
        assert.equal(loadLayers({ snapshots: "all" }, undefined, {}).snapshots, "all", "inherited")
        assert.equal(loadLayers({ snapshots: "all" }, undefined, { snapshots: "off" }).snapshots, "off", "overridden")
        assert.equal(loadLayers({ snapshots: "all" }, { snapshots: "off" }).snapshots, "off", "config dir overrides")
        assert.equal(loadLayers({ debug: true }, undefined, {}).debug, true, "inherited")
        assert.equal(loadLayers({ debug: true }, undefined, { debug: false }).debug, false, "overridden")
    })

    it("T-13: omitted keys load documented defaults without unknown-key warnings", () => {
        const toasts: any[] = []
        const config = loadLayers({ debug: true }, undefined, undefined, toasts)
        assert.equal(config.snapshots, "off", "CP-ctx-085: debug alone does not opt snapshots in")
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
        TEST_DATA_HOME,
        "opencode",
        "log",
        "icm",
        "daily",
        date,
        `${date}_${sessionId}.log`,
    )
}

function contextSessionDir(sessionId: string): string {
    return join(TEST_DATA_HOME, "opencode", "log", "icm", "context", sessionId)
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
    // CP-ctx-072 split T-56: links ABOVE ICM's folder are followed (T-D1), a link AT it is
    // refused (T-D2), and the Logger takes the process's one root without ever throwing.
    // CP-ctx-100: the root is `<data>/opencode/log/icm`, so this case switches XDG_DATA_HOME.
    it("T-56 Logger half: create then realpath, follow ancestor links, refuse the icm link, retain one root", async () => {
        const logRootApi = await import("../lib/log-root.js")
        const priorDataHome = process.env.XDG_DATA_HOME
        const freshHome = join(TEST_ROOT, "t56-fresh-home")
        const alternateHome = join(TEST_ROOT, "t56-alternate-home")
        const expectedRoot = join(freshHome, "opencode", "log", "icm")
        const linkType = process.platform === "win32" ? "junction" : "dir"

        try {
            await mkdir(freshHome, { recursive: true })
            process.env.XDG_DATA_HOME = freshHome
            logRootApi.resetLogRootForTests()
            assert.equal(existsSync(expectedRoot), false, "fixture starts without the log root")

            const resolved = logPathsApi.resolveIcmLogRoot()
            assert.equal(existsSync(expectedRoot), true, "resolver creates the absent root")
            assert.equal(
                resolved,
                realpathSync.native(expectedRoot),
                "resolver returns the real path",
            )

            const logger = new loggerApi.Logger(false, "all")
            process.env.XDG_DATA_HOME = alternateHome
            await logger.forSession("ses_t56").saveContext("ses_t56", sampleMessages())

            assert.equal(
                existsSync(join(resolved, "context", "ses_t56")),
                true,
                "scoped logger stays under the base logger's resolved root",
            )
            assert.equal(
                existsSync(join(alternateHome, "opencode", "log", "icm")),
                false,
                "forSession does not resolve or create a second root",
            )

            // An ancestor link relocates the whole root and is followed.
            const realHome = join(TEST_ROOT, "t56-real-home")
            const linkedHome = join(TEST_ROOT, "t56-linked-home")
            await mkdir(realHome, { recursive: true })
            await symlink(realHome, linkedHome, linkType)
            process.env.XDG_DATA_HOME = linkedHome
            assert.equal(
                logPathsApi.resolveIcmLogRoot(),
                realpathSync.native(join(realHome, "opencode", "log", "icm")),
                "an ancestor link is followed to the canonical root",
            )

            // A link at ICM's own folder is refused, and the Logger does not throw on it.
            const outside = join(TEST_ROOT, "t56-outside")
            const leafHome = join(TEST_ROOT, "t56-leaf-home")
            await mkdir(outside, { recursive: true })
            await mkdir(join(leafHome, "opencode", "log"), { recursive: true })
            await symlink(outside, join(leafHome, "opencode", "log", "icm"), linkType)
            process.env.XDG_DATA_HOME = leafHome
            assert.throws(
                () => logPathsApi.resolveIcmLogRoot(),
                /refuses a (?:linked|reparse-point) folder/,
            )
            logRootApi.resetLogRootForTests()
            const consoleError = mock.method(console, "error", () => {})
            try {
                const disabled = new loggerApi.Logger(true, "all")
                assert.equal(disabled.enabled, false, "an unavailable root disables the Logger")
                assert.equal(disabled.snapshotMode, "off")
            } finally {
                consoleError.mock.restore()
            }
        } finally {
            if (priorDataHome === undefined) delete process.env.XDG_DATA_HOME
            else process.env.XDG_DATA_HOME = priorDataHome
            logRootApi.resetLogRootForTests()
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

describe("CP-044 step 7 — select, detach, verify, and publish without deletion", () => {
    type Maintenance = typeof import("../lib/log-maintenance.js")
    type SnapshotFixture = readonly [name: string, content: Buffer]

    interface CapturedLogger {
        logger: {
            info(message: string, data?: unknown): void
            error(message: string, data?: unknown): void
        }
        info: { message: string; data?: unknown }[]
        errors: { message: string; data?: unknown }[]
    }

    interface ArchivedFixture {
        maintenance: Maintenance
        root: string
        contextDirectory: string
        sessionDirectory: string
        stagingDirectory: string
        snapshots: SnapshotFixture[]
        logger: CapturedLogger
        result: Exclude<
            Awaited<ReturnType<Maintenance["archiveDetachedGeneration"]>>,
            { status: "failed" }
        >
    }

    const GIB_BYTES = 1024 ** 3

    function captureLogger(): CapturedLogger {
        const info: { message: string; data?: unknown }[] = []
        const errors: { message: string; data?: unknown }[] = []
        return {
            logger: {
                info(message, data) {
                    info.push({ message, data })
                },
                error(message, data) {
                    errors.push({ message, data })
                },
            },
            info,
            errors,
        }
    }

    function runArchiveReader(
        readerPath: string,
        args: string[],
    ): { status: number; output: string } {
        const result = spawnSync(process.execPath, [readerPath, ...args], { encoding: "utf8" })
        return {
            status: result.status ?? -1,
            output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
        }
    }

    async function createSession(
        label: string,
        sessionId: string,
        snapshots: readonly SnapshotFixture[],
    ): Promise<{ root: string; contextDirectory: string; sessionDirectory: string }> {
        const root = join(TEST_ROOT, label)
        const contextDirectory = join(root, "context")
        const sessionDirectory = join(contextDirectory, sessionId)
        await mkdir(sessionDirectory, { recursive: true })
        for (const [name, content] of snapshots) {
            await writeFile(join(sessionDirectory, name), content)
        }
        return { root, contextDirectory, sessionDirectory }
    }

    async function archiveFixture(
        label: string,
        sessionId: string,
        snapshots: readonly SnapshotFixture[],
        verifier?: Parameters<Maintenance["archiveDetachedGeneration"]>[0]["verifier"],
    ): Promise<
        | ArchivedFixture
        | {
              maintenance: Maintenance
              root: string
              contextDirectory: string
              sessionDirectory: string
              stagingDirectory: string
              snapshots: SnapshotFixture[]
              logger: CapturedLogger
              result: Extract<
                  Awaited<ReturnType<Maintenance["archiveDetachedGeneration"]>>,
                  { status: "failed" }
              >
          }
    > {
        const maintenance = await import("../lib/log-maintenance.js")
        const paths = await createSession(label, sessionId, snapshots)
        const scan = await maintenance.scanSnapshotSession({
            logRoot: paths.root,
            sessionId,
            plainDays: 1,
            sessionCapGiB: 0,
            now: new Date("2026-08-20T00:00:00.000Z"),
        })
        const selection = maintenance.selectSnapshotGeneration(scan)
        assert.ok(selection !== null)
        assert.equal(selection.trigger, "dormancy")
        const stagingDirectory = await maintenance.createGenerationStagingDirectory(
            paths.root,
            sessionId,
        )
        const detached = await maintenance.detachFrozenSelection(selection, stagingDirectory)
        assert.equal(detached.status, "detached")
        assert.equal(detached.detached.length, snapshots.length)
        const logger = captureLogger()
        const result = await maintenance.archiveDetachedGeneration({
            logRoot: paths.root,
            contextDirectory: paths.contextDirectory,
            stagingDirectory,
            sessionId,
            logger: logger.logger,
            verifier,
        })
        return {
            maintenance,
            ...paths,
            stagingDirectory,
            snapshots: [...snapshots],
            logger,
            result: result as any,
        }
    }

    async function requirePublished(
        fixture: Awaited<ReturnType<typeof archiveFixture>>,
    ): Promise<ArchivedFixture> {
        if (fixture.result.status === "failed") {
            assert.fail(`archive failed: ${fixture.result.reason}: ${fixture.result.error}`)
        }
        assert.equal(fixture.result.status, "published")
        return fixture as ArchivedFixture
    }

    async function decodedFrames(
        maintenance: Maintenance,
        archivePath: string,
    ): Promise<Map<string, Buffer>> {
        const frames = new Map<string, Buffer>()
        for await (const frame of maintenance.decodeSnapshotArchive(archivePath)) {
            frames.set(frame.name, frame.content)
        }
        return frames
    }

    async function assertSnapshotBytes(
        actual: Map<string, Buffer>,
        expected: readonly SnapshotFixture[],
    ): Promise<void> {
        assert.equal(actual.size, expected.length)
        for (const [name, content] of expected) {
            assert.deepEqual(actual.get(name), content, `${name} is byte-identical`)
        }
    }

    async function atomicPublishReplacement(path: string, content: Buffer): Promise<void> {
        const temp = `${path}.producer-${process.pid}-${Math.random().toString(16).slice(2)}.part`
        await writeFile(temp, content)
        await link(temp, path)
        await unlink(temp)
    }

    it("T-4: a varied synthetic generation round-trips byte-identically through the internal decoder", async () => {
        const snapshots: SnapshotFixture[] = [
            ["2026-07-01T00-00-00-000Z.json", Buffer.from('{"small":true}')],
            ["2026-07-01T01-00-00-000Z.json", Buffer.alloc(4097, 0xab)],
            ["2026-07-01T02-00-00-000Z.json", Buffer.from([0, 1, 2, 3, 255, 0, 254])],
        ]
        const fixture = await requirePublished(
            await archiveFixture("step7-t4", "ses_t4", snapshots),
        )
        await fixture.maintenance.verifySnapshotArchiveAgainstDetachedOriginals(
            fixture.result.finalPath,
            fixture.result.manifest,
            fixture.stagingDirectory,
        )
        const decoded = await decodedFrames(fixture.maintenance, fixture.result.finalPath)
        await assertSnapshotBytes(decoded, snapshots)
        assert.equal(existsSync(fixture.result.tempPath), false, "promoted temp name is removed")
        assert.equal(existsSync(fixture.result.recoveryPath), true, "recovery hardlink remains")
        assert.equal(existsSync(fixture.result.finalPath), true, "final hardlink remains")
        assert.deepEqual(
            (await readdir(fixture.stagingDirectory)).sort(),
            snapshots.map(([name]) => name).sort(),
            "normal success leaves only detached originals in staging",
        )
        assert.equal(fixture.logger.errors.length, 0)
    })

    it("T-5: declared frame length defeats an adversarial delimiter inside snapshot bytes", async () => {
        const snapshots: SnapshotFixture[] = [
            [
                "2026-07-02T00-00-00-000Z.json",
                Buffer.from(
                    "before\n===ICM-SNAPSHOT 2020-01-01T00-00-00-000Z.json 999 deadbeef===\nafter",
                ),
            ],
            ["2026-07-02T01-00-00-000Z.json", Buffer.from("ordinary tail")],
        ]
        const fixture = await requirePublished(
            await archiveFixture("step7-t5", "ses_t5", snapshots),
        )
        await assertSnapshotBytes(
            await decodedFrames(fixture.maintenance, fixture.result.finalPath),
            snapshots,
        )
    })

    it("T-6: shrinking sawtooth snapshots all survive; no last-or-largest reduction occurs", async () => {
        const sizes = [8192, 1536, 7168, 256, 4096, 64]
        const snapshots: SnapshotFixture[] = sizes.map((size, index) => [
            `2026-07-03T${String(index).padStart(2, "0")}-00-00-000Z.json`,
            Buffer.alloc(size, index + 1),
        ])
        const fixture = await requirePublished(
            await archiveFixture("step7-t6", "ses_t6", snapshots),
        )
        const decoded = await decodedFrames(fixture.maintenance, fixture.result.finalPath)
        await assertSnapshotBytes(decoded, snapshots)
        assert.deepEqual(
            fixture.result.manifest.files.map((file) => file.bytes),
            sizes,
            "the manifest preserves the full shrinking sawtooth",
        )
    })

    it("T-7: a corrupt decoder removes only its own temp and leaves every detached original", async () => {
        const snapshots: SnapshotFixture[] = [
            ["2026-07-04T00-00-00-000Z.json", Buffer.from("alpha")],
            ["2026-07-04T01-00-00-000Z.json", Buffer.from("beta")],
        ]
        const fixture = await archiveFixture("step7-t7", "ses_t7", snapshots, {
            createDecompressor: () =>
                new Transform({
                    transform(_chunk, _encoding, callback) {
                        callback()
                    },
                    flush(callback) {
                        this.push(Buffer.from("corrupt decoded payload"))
                        callback()
                    },
                }),
        })
        assert.equal(fixture.result.status, "failed")
        if (fixture.result.status !== "failed") assert.fail("expected verification failure")
        assert.equal(fixture.result.reason, "verification-failed")
        assert.equal(
            existsSync(fixture.result.tempPath ?? ""),
            false,
            "own unverified temp removed",
        )
        assert.equal(
            (await readdir(fixture.contextDirectory)).some(
                (name) => logPathsApi.parseArchiveName(name) !== null,
            ),
            false,
            "no final archive is published",
        )
        for (const [name, content] of snapshots) {
            assert.deepEqual(
                await readFile(join(fixture.stagingDirectory, name)),
                content,
                `${name} remains recoverable in staging`,
            )
        }
        assert.ok(
            fixture.logger.errors.some(
                (entry) => (entry.data as any)?.reason === "verification-failed",
            ),
            "the failure is logged at error",
        )
    })

    it("T-17: a corrupt header is only a damaged index; reader payload commands still work", async () => {
        const snapshots: SnapshotFixture[] = [
            ["2026-07-05T00-00-00-000Z.json", Buffer.from("needle first payload")],
            ["2026-07-05T01-00-00-000Z.json", Buffer.from("second payload")],
        ]
        const fixture = await requirePublished(
            await archiveFixture("step7-t17", "ses_t17", snapshots),
        )
        const readerDirectory = join(fixture.root, "archive-reader")
        await fixture.maintenance.syncArchiveReaderFiles(readerDirectory)
        const readerPath = join(readerDirectory, "read-archive.mjs")

        const handle = await open(fixture.result.finalPath, "r+")
        try {
            const prefix = Buffer.alloc(9)
            await handle.read(prefix, 0, prefix.length, 0)
            assert.ok(prefix.readUInt32BE(5) > 0)
            await handle.write(Buffer.from("!"), 0, 1, 9)
        } finally {
            await handle.close()
        }

        const verified = runArchiveReader(readerPath, ["verify", fixture.result.finalPath])
        assert.equal(verified.status, 1)
        assert.match(verified.output, /verify: DAMAGED/)
        assert.match(verified.output, /index regenerated from the payload/)

        const extractedDirectory = join(fixture.root, "t17-extracted")
        const extracted = runArchiveReader(readerPath, [
            "extract",
            fixture.result.finalPath,
            extractedDirectory,
        ])
        assert.equal(extracted.status, 0, extracted.output)
        for (const [name, content] of snapshots) {
            assert.deepEqual(await readFile(join(extractedDirectory, name)), content)
        }

        const cat = runArchiveReader(readerPath, ["cat", fixture.result.finalPath, snapshots[0][0]])
        assert.equal(cat.status, 0, cat.output)
        assert.match(cat.output, /needle first payload/)
        const search = runArchiveReader(readerPath, [
            "search",
            "needle",
            "--root",
            fixture.contextDirectory,
        ])
        assert.equal(search.status, 0, search.output)
        assert.match(search.output, /ses_t17/)
        assert.match(search.output, /needle first payload/)
    })

    it("T-21: the installed read-archive.mjs extracts writer output byte-for-byte", async () => {
        const snapshots: SnapshotFixture[] = [
            ["2026-07-06T00-00-00-000Z.json", Buffer.from("line one\nline two\n")],
            ["2026-07-06T01-00-00-000Z.json", Buffer.alloc(3137, 0x5a)],
        ]
        const fixture = await requirePublished(
            await archiveFixture("step7-t21", "ses_t21", snapshots),
        )
        const readerDirectory = join(fixture.root, "archive-reader")
        await fixture.maintenance.syncArchiveReaderFiles(readerDirectory)
        const readerPath = join(readerDirectory, "read-archive.mjs")
        const extractedDirectory = join(fixture.root, "reader-extract")
        const extracted = runArchiveReader(readerPath, [
            "extract",
            fixture.result.finalPath,
            extractedDirectory,
        ])
        assert.equal(extracted.status, 0, extracted.output)
        for (const [name, content] of snapshots) {
            assert.deepEqual(await readFile(join(extractedDirectory, name)), content)
        }
        await fixture.maintenance.verifySnapshotArchiveAgainstDetachedOriginals(
            fixture.result.finalPath,
            fixture.result.manifest,
            fixture.stagingDirectory,
        )

        const reader: any = await import(pathToFileURL(readerPath).href)
        assert.equal(
            fixture.maintenance.computeManifestSha256(fixture.result.manifest.files),
            reader.computeManifestSha256(fixture.result.manifest.files),
            "writer and independent reader hash the same canonical manifest bytes",
        )
    })

    it("cost fix D3: a compact one-line prepared-request snapshot archives and reads back", async () => {
        // The shape `savePreparedRequest` now writes (CP-ctx-081: the header-format record): one compact
        // JSON line, ~1 MB, with escaped newlines inside content and a needle deep in the line.
        const request = {
            system: [{ type: "text", text: "system\nprompt" }],
            messages: Array.from({ length: 400 }, (_, index) => ({
                role: index % 2 ? "assistant" : "user",
                content: [{ type: "text", text: `${index === 333 ? "needle-d3 " : ""}${"x".repeat(2500)}\nmore` }],
            })),
            tools: [{ name: "read" }],
        }
        const { encodeSnapshot } = await import("../lib/host/v2/snapshot-record.js")
        const record = encodeSnapshot({ header: t11Header("msg_d3", 0, 400), facts: null, sources: undefined }, request)
        const body = Buffer.from(record, "utf8")
        assert.equal(body.includes(0x0a), false, "one line")
        const snapshots: SnapshotFixture[] = [["2026-07-07T00-00-00-000Z.json", body]]
        const fixture = await requirePublished(await archiveFixture("costfix-d3", "ses_d3", snapshots))
        const readerDirectory = join(fixture.root, "archive-reader")
        await fixture.maintenance.syncArchiveReaderFiles(readerDirectory)
        const readerPath = join(readerDirectory, "read-archive.mjs")
        const extractedDirectory = join(fixture.root, "d3-extract")
        const extracted = runArchiveReader(readerPath, ["extract", fixture.result.finalPath, extractedDirectory])
        assert.equal(extracted.status, 0, extracted.output)
        const back = await readFile(join(extractedDirectory, snapshots[0][0]))
        assert.deepEqual(back, body, "byte-for-byte")
        assert.deepEqual(JSON.parse(back.toString("utf8")).request, request, "parses to the same request")
        const search = runArchiveReader(readerPath, ["search", "needle-d3", "--root", fixture.contextDirectory])
        assert.equal(search.status, 0, search.output)
        const hit = search.output.split("\n").find((line) => line.includes("needle-d3"))
        assert.ok(hit, search.output.slice(0, 500))
        assert.ok(hit!.length < 1000, "a long line is reported as a clipped window, not the whole snapshot")
        assert.match(hit!, /^ses_d3 {2}2026-07-07T00-00-00-000Z\.json {2}1: .\[\d+ chars\].*needle-d3/)
    })

    // CP-ctx-081 T-11: the ICM 3.x capture commands over plain and archived captures.
    function t11Header(assistantMessageID: string, attempt: number, messages: number) {
        return {
            sessionID: "ses_t11", assistantMessageID, attempt, revision: 3 + attempt,
            capture: { mode: "all" as const, reasons: [] as const },
            phase: { sampledAt: "row-capture" as const, mode: "optimize", management: false, entered: false,
                checkpoint: attempt === 1, checkpointClosing: false, overflow: false, cycle: 2 },
            figure: { state: "done" as const, projected: 12_345, overTrigger: false },
            floor: null, messages,
        }
    }

    it("CP-ctx-081 T-11: requests, cat --session (key, message, --part) and diff over plain and archived captures", async () => {
        const { encodeSnapshot } = await import("../lib/host/v2/snapshot-record.js")
        const msg = (role: string, text: string) => ({ role, content: [{ type: "text", text }] })
        const user = msg("user", "first question"), answer = msg("assistant", "an answer")
        const toolA = { role: "tool", content: [{ type: "tool-result", id: "c1", name: "read", result: { type: "text", value: "A" } }] }
        const toolB = { role: "tool", content: [{ type: "tool-result", id: "c2", name: "read", result: { type: "text", value: "B" } }] }
        const tail = msg("user", "request-only notice")
        const record = (id: string, attempt: number, messages: object[], rows: any[], model = "gpt-a") =>
            encodeSnapshot({
                header: t11Header(id, attempt, messages.length),
                facts: null,
                sources: new Map(messages.map((message, index) => [message, rows[index]] as const)
                    .filter(([, row]) => row !== null)
                    .map(([message, row]) => [message, { row: row![0] as string, ...(row!.length > 1 ? { item: row![1] as number } : {}) }])),
            }, { model: { id: model, provider: "p", route: { id: "r", protocol: "x", transport: { id: "t" }, endpoint: { baseURL: "https://h.test/v1?k=1" } } },
                system: [{ type: "text", text: "sys" }], messages, tools: [] })
        // A: user, answer, two tool results of one row (items 1, 2), a request-only tail.
        const a = record("msg_a", 0, [user, answer, toolA, toolB, tail], [["msg_u"], ["msg_x"], ["msg_t", 1], ["msg_t", 2], null])
        // B: answer moved before user; tool item 2 changed; item 1 removed; a new message; the same tail.
        const toolB2 = { role: "tool", content: [{ type: "tool-result", id: "c2", name: "read", result: { type: "text", value: "B changed" } }] }
        const added = msg("user", "a new turn")
        const b = record("msg_b", 0, [answer, user, toolB2, added, tail], [["msg_x"], ["msg_u"], ["msg_t", 2], ["msg_n"], null], "gpt-b")
        const b1 = record("msg_b", 1, [answer], [["msg_x"]])
        const keys = ["2026-07-08T00-00-00-000Z", "2026-07-08T00-00-01-000Z", "2026-07-08T01-00-00-000Z", "2026-07-08T01-00-01-000Z", "2026-07-08T01-00-02-000Z"]
        const fixture = await requirePublished(await archiveFixture("cp081-t11", "ses_t11", [
            [`${keys[0]}.json`, Buffer.from(a)],
            [`${keys[1]}.json`, Buffer.from(b)],
        ]))
        await mkdir(fixture.sessionDirectory, { recursive: true })
        const nonCanonical = record("msg_c", 0, [msg("user", "plain text")], [["msg_p"]]).replace("plain text", "pl\\u0061in text")
        await writeFile(join(fixture.sessionDirectory, `${keys[2]}.json`), b1)
        await writeFile(join(fixture.sessionDirectory, `${keys[3]}.json`), JSON.stringify([{ role: "user", parts: [] }]))
        await writeFile(join(fixture.sessionDirectory, `${keys[4]}.json`), nonCanonical)
        await writeFile(join(fixture.sessionDirectory, `${keys[4]}.abc.part`), "{unpublished")
        const readerDirectory = join(fixture.root, "archive-reader")
        await fixture.maintenance.syncArchiveReaderFiles(readerDirectory)
        const reader = join(readerDirectory, "read-archive.mjs")
        const run = (...args: string[]) => runArchiveReader(reader, [...args, "--root", fixture.contextDirectory])
        const archiveName = fixture.result.finalPath.split(/[\\/]/).at(-1)!

        const listed = run("requests", "--session", "ses_t11")
        assert.equal(listed.status, 0, listed.output)
        const lines = listed.output.trim().split("\n").filter((line) => !line.startsWith("#"))
        assert.deepEqual(lines.map((line) => line.split("  ").slice(0, 3).join(" ")), [
            `${keys[0]} ${archiveName} msg_a/0`,
            `${keys[1]} ${archiveName} msg_b/0`,
            `${keys[2]} plain msg_b/1`,
            `${keys[3]} plain unrecognized`,
            `${keys[4]} plain msg_c/0`,
        ])
        assert.match(lines[2], /rev:4 {2}all {2}optimize:checkpoint@row {2}cycle:2 {2}figure:12345 {2}msgs:1/)

        const byKey = run("cat", "--session", "ses_t11", "--key", keys[0])
        assert.equal(byKey.status, 0, byKey.output)
        assert.equal(byKey.output, a)
        const ambiguous = run("cat", "--session", "ses_t11", "--message", "msg_b")
        assert.equal(ambiguous.status, 1)
        assert.match(ambiguous.output, /matches 2 captures/)
        assert.ok(ambiguous.output.includes(keys[1]) && ambiguous.output.includes(keys[2]), "both candidates listed")
        const byAttempt = run("cat", "--session", "ses_t11", "--message", "msg_b/1")
        assert.equal(byAttempt.status, 0, byAttempt.output)
        assert.equal(byAttempt.output, b1)
        const missing = run("cat", "--session", "ses_t11", "--message", "msg_zz")
        assert.equal(missing.status, 1)
        assert.match(missing.output, /no capture msg_zz/)
        for (const part of ["header", "request", "sources"]) {
            const printed = run("cat", "--session", "ses_t11", "--key", keys[0], "--part", part)
            assert.equal(printed.status, 0, printed.output)
            const start = a.indexOf(`"${part}":`) + part.length + 3
            assert.equal(printed.output, a.slice(start, start + printed.output.length), `${part} is the file's own slice`)
            assert.equal(printed.output, JSON.stringify(JSON.parse(a)[part]))
        }
        assert.ok(JSON.parse(a).request.model.icm === "descriptor" && !a.includes("k=1"), "the fixture is a redacted capture")
        const refused = run("cat", "--session", "ses_t11", "--key", keys[4], "--part", "request")
        assert.equal(refused.status, 1)
        assert.match(refused.output, /not in canonical JSON form/)
        const raw = run("cat", "--session", "ses_t11", "--key", keys[4])
        assert.equal(raw.status, 0)
        assert.equal(raw.output, nonCanonical)
        const unrecognized = run("cat", "--session", "ses_t11", "--key", keys[3], "--part", "header")
        assert.equal(unrecognized.status, 1)
        assert.match(unrecognized.output, /not an ICM 3\.x capture/)

        const diff = run("diff", "--session", "ses_t11", keys[0], keys[1])
        assert.equal(diff.status, 0, diff.output)
        assert.match(diff.output, /assistantMessageID: "msg_a" -> "msg_b"/)
        assert.match(diff.output, /model\.id: "gpt-a" -> "gpt-b"/)
        assert.match(diff.output, /messages: 5 -> 5/)
        assert.match(diff.output, /removed {2}#2 tool/, "item 1 of the tool row is removed, not matched by its row alone")
        assert.match(diff.output, /changed {2}#3 -> #2 tool/, "item 2 is matched by (row, item)")
        assert.match(diff.output, /added {4}#3 user/)
        assert.match(diff.output, /moved {4}#[01] -> #[01]/)
        assert.match(diff.output, /\(matched by content\)|matched by content only/, "the unsourced tail is matched by content and labelled")
        const files = runArchiveReader(reader, ["diff", "--files", join(fixture.sessionDirectory, `${keys[2]}.json`), join(fixture.sessionDirectory, `${keys[2]}.json`)])
        assert.equal(files.status, 0, files.output)
        assert.match(files.output, /no differences/)

        // Failures name the file and exit 1; usage errors exit 2.
        await writeFile(join(fixture.sessionDirectory, "2026-07-08T02-00-00-000Z.json"), "{not json")
        const broken = run("requests", "--session", "ses_t11")
        assert.equal(broken.status, 1)
        assert.match(broken.output, /2026-07-08T02-00-00-000Z\.json: malformed JSON/)
        const wrongRows = JSON.parse(b1)
        wrongRows.sources.rows.push(null)
        await writeFile(join(fixture.sessionDirectory, "2026-07-08T02-00-01-000Z.json"), JSON.stringify(wrongRows))
        const badDiff = run("diff", "--session", "ses_t11", keys[2], "2026-07-08T02-00-01-000Z")
        assert.equal(badDiff.status, 1)
        assert.match(badDiff.output, /2026-07-08T02-00-01-000Z\.json: sources\.rows has 2 entries for 1 message/)
        assert.equal(run("cat", "--session", "ses_t11").status, 2)
        assert.equal(run("requests").status, 2)
        assert.equal(run("requests", "--session", "../escape").status, 2)
    })

    // CP-ctx-081 T-11, implementation-review regressions (2026-11-07T14-42 review, F1, F2, F4): each case fails
    // on the reviewed reader and passes only with its fix. stdout and stderr are asserted separately.
    it("CP-ctx-081 T-11 (review): diff keeps known sources apart; failures print nothing and name the file; captures are selected by key", async () => {
        const { encodeSnapshot } = await import("../lib/host/v2/snapshot-record.js")
        const msg = (role: string, text: string) => ({ role, content: [{ type: "text", text }] })
        const record = (id: string, messages: object[], rows: readonly (readonly (string | number)[] | null)[] | null) =>
            encodeSnapshot({
                header: t11Header(id, 0, messages.length),
                facts: null,
                sources: rows === null ? undefined : new Map(messages.map((message, index) => [message, rows[index]] as const)
                    .filter(([, row]) => row !== null)
                    .map(([message, row]) => [message, { row: row![0] as string, ...(row!.length > 1 ? { item: row![1] as number } : {}) }])),
            }, { system: [], messages, tools: [] })
        const same = msg("assistant", "same bytes")
        const k = (n: number) => `2026-07-09T00-00-0${n}-000Z`
        const archived = record("msg_arch", [same], [["msg_k"]])
        const fixture = await requirePublished(await archiveFixture("cp081-t11r", "ses_t11r", [[`${k(0)}.json`, Buffer.from(archived)]]))
        await mkdir(fixture.sessionDirectory, { recursive: true })
        const readerDirectory = join(fixture.root, "archive-reader")
        await fixture.maintenance.syncArchiveReaderFiles(readerDirectory)
        const reader = join(readerDirectory, "read-archive.mjs")
        const exec = (...args: string[]) => {
            const result = spawnSync(process.execPath, [reader, ...args], { encoding: "utf8" })
            return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
        }
        const run = (...args: string[]) => exec(...args, "--root", fixture.contextDirectory)
        const put = (name: string, text: string) => writeFile(join(fixture.sessionDirectory, name), text)

        // F1: two messages with known, different sources are never paired by content, even with equal bytes.
        const pairs = join(fixture.root, "pairs")
        await mkdir(pairs, { recursive: true })
        const diffOf = async (label: string, a: string, b: string) => {
            await writeFile(join(pairs, `${label}-a.json`), a)
            await writeFile(join(pairs, `${label}-b.json`), b)
            return exec("diff", "--files", join(pairs, `${label}-a.json`), join(pairs, `${label}-b.json`))
        }
        for (const [label, left, right] of [
            ["item", [["msg_a", 1]], [["msg_a", 2]]],
            ["row", [["msg_a"]], [["msg_b"]]],
        ] as const) {
            const changed = await diffOf(label, record("msg_d", [same], left), record("msg_d", [same], right))
            assert.equal(changed.status, 0, changed.stderr)
            assert.match(changed.stdout, /removed {2}#0 assistant/, `${label}: the old source is reported`)
            assert.match(changed.stdout, /added {4}#0 assistant/, `${label}: the new source is reported`)
            assert.doesNotMatch(changed.stdout, /no differences|matched by content/, `${label}: not hidden as a content match`)
        }
        // Repeated identical (row, item): identity counts occurrences, so equal requests diff clean and a swap is
        // two changes, never a content re-pairing.
        const x = msg("user", "x"), y = msg("user", "y")
        const twice = [["msg_t", 1], ["msg_t", 1]] as const
        const repeated = await diffOf("repeat", record("msg_d", [x, y], [...twice]), record("msg_d", [x, y], [...twice]))
        assert.equal(repeated.status, 0, repeated.stderr)
        assert.match(repeated.stdout, /# no differences/)
        const swapped = await diffOf("swap", record("msg_d", [x, y], [...twice]), record("msg_d", [y, x], [...twice]))
        assert.match(swapped.stdout, /changed {2}#0 -> #0 user/)
        assert.match(swapped.stdout, /changed {2}#1 -> #1 user/)
        // Mixed control: a sourced message and an unsourced one with equal bytes still pair, labelled by content.
        const mixed = await diffOf("mixed", record("msg_d", [same], [["msg_k"]]), record("msg_d", [same], null))
        assert.equal(mixed.status, 0, mixed.stderr)
        assert.doesNotMatch(mixed.stdout, /removed|added/)
        assert.match(mixed.stdout, /matched by content/)

        // F4: a capture is identified by its key. Byte-identical records at two keys are two candidates; a plain and
        // an archived copy of one key with equal bytes are one capture.
        const twin = record("msg_probe", [same], [["msg_k"]])
        await put(`${k(1)}.json`, twin)
        await put(`${k(2)}.json`, twin)
        const twins = run("cat", "--session", "ses_t11r", "--message", "msg_probe/0")
        assert.equal(twins.status, 1)
        assert.equal(twins.stdout, "")
        assert.match(twins.stderr, /matches 2 captures/)
        assert.ok(twins.stderr.includes(k(1)) && twins.stderr.includes(k(2)), twins.stderr)
        await put(`${k(0)}.json`, archived)
        const copies = run("cat", "--session", "ses_t11r", "--message", "msg_arch")
        assert.equal(copies.status, 0, copies.stderr)
        assert.equal(copies.stdout, archived)

        // F2: raw cat validates before printing; nothing reaches stdout.
        await put(`${k(3)}.json`, "{bad-json")
        await put(`${k(4)}.json`, "[]")
        const wrong = JSON.parse(record("msg_bad", [same], [["msg_k"]]))
        wrong.sources.rows.push(null)
        await put(`${k(5)}.json`, JSON.stringify(wrong))
        for (const [key, pattern] of [
            [k(3), new RegExp(`${k(3)}\\.json: malformed JSON`)],
            [k(4), /not an ICM 3\.x capture/],
            [k(5), new RegExp(`${k(5)}\\.json: sources\\.rows has 2 entries for 1 message`)],
        ] as const) {
            const raw = run("cat", "--session", "ses_t11r", "--key", key)
            assert.equal(raw.status, 1, `${key}: refused`)
            assert.equal(raw.stdout, "", `${key}: no bytes printed`)
            assert.match(raw.stderr, pattern)
        }
        // A message selection that an invalid file may answer fails and names that file: by its header's identity,
        // or because it cannot be read at all. An invalid file naming another message is not a candidate.
        const byIdentity = run("cat", "--session", "ses_t11r", "--message", "msg_bad/0")
        assert.equal(byIdentity.status, 1)
        assert.equal(byIdentity.stdout, "")
        assert.ok(byIdentity.stderr.includes(`${k(5)}.json`) && byIdentity.stderr.includes("sources.rows"), byIdentity.stderr)
        const unreadable = run("cat", "--session", "ses_t11r", "--message", "msg_arch")
        assert.equal(unreadable.status, 1)
        assert.equal(unreadable.stdout, "")
        assert.ok(unreadable.stderr.includes(`${k(3)}.json`), unreadable.stderr)
        assert.ok(!unreadable.stderr.includes(`${k(5)}.json`), unreadable.stderr)
        // requests: no partial listing; every invalid file named; an unrecognized file is not a failure.
        const listing = run("requests", "--session", "ses_t11r")
        assert.equal(listing.status, 1)
        assert.equal(listing.stdout, "")
        assert.ok(listing.stderr.includes(`${k(3)}.json`) && listing.stderr.includes(`${k(5)}.json`), listing.stderr)
        assert.ok(!listing.stderr.includes(`${k(4)}.json`), listing.stderr)
        // An unreadable archive is named.
        await rm(join(fixture.sessionDirectory, `${k(3)}.json`))
        await rm(join(fixture.sessionDirectory, `${k(5)}.json`))
        const badArchive = `ses_t11r.${k(8)}__${k(9)}.icmsnap`
        await writeFile(join(fixture.contextDirectory, badArchive), Buffer.from("BAD!this is not an archive"))
        const archiveFailure = run("requests", "--session", "ses_t11r")
        assert.equal(archiveFailure.status, 1)
        assert.equal(archiveFailure.stdout, "")
        assert.ok(archiveFailure.stderr.includes(badArchive), archiveFailure.stderr)
    })

    // CP-ctx-081 T-11, recheck regressions (2026-11-07T14-42 review, Recheck R1, R2): each case fails on the
    // e1451897 reader and passes only with its fix; the controls keep the useful selections working.
    it("CP-ctx-081 T-11 (recheck): an unknown attempt never rules a file out; any other copy of a selected key fails", async () => {
        const { encodeSnapshot } = await import("../lib/host/v2/snapshot-record.js")
        const message = { role: "assistant", content: [{ type: "text", text: "probe" }] }
        const record = (id: string, attempt: number) =>
            encodeSnapshot({
                header: t11Header(id, attempt, 1),
                facts: null,
                sources: new Map([[message, { row: "msg_k" }]]),
            }, { system: [], messages: [message], tools: [] })
        const k = (n: number) => `2026-07-10T00-00-0${n}-000Z`
        const setup = async (label: string, sessionId: string, archived: string) => {
            const fixture = await requirePublished(await archiveFixture(label, sessionId, [[`${k(0)}.json`, Buffer.from(archived)]]))
            await mkdir(fixture.sessionDirectory, { recursive: true })
            const readerDirectory = join(fixture.root, "archive-reader")
            await fixture.maintenance.syncArchiveReaderFiles(readerDirectory)
            const reader = join(readerDirectory, "read-archive.mjs")
            const run = (...args: string[]) => {
                const result = spawnSync(process.execPath, [reader, ...args, "--root", fixture.contextDirectory], { encoding: "utf8" })
                return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
            }
            const put = (name: string, text: string) => writeFile(join(fixture.sessionDirectory, name), text)
            return { fixture, run, put }
        }

        // R1: an invalid file naming the requested message with a missing, null, string, negative or fractional
        // attempt could be that capture, with or without another problem, so the selection fails and names it.
        const target = record("msg_target", 0)
        const r1 = await setup("cp081-t11r1", "ses_t11r1", record("msg_unrelated", 0))
        await r1.put(`${k(1)}.json`, target)
        for (const [label, attempt] of [
            ["missing", undefined],
            ["null", null],
            ["string", "0"],
            ["negative", -1],
            ["fraction", 0.5],
        ] as const) {
            for (const otherProblem of [false, true]) {
                const bad = JSON.parse(record("msg_target", 0))
                if (attempt === undefined) delete bad.header.attempt
                else bad.header.attempt = attempt
                if (otherProblem) bad.sources.rows.push(null)
                await r1.put(`${k(2)}.json`, JSON.stringify(bad))
                const selected = r1.run("cat", "--session", "ses_t11r1", "--message", "msg_target/0")
                const what = `${label}${otherProblem ? " + wrong rows" : ""}`
                assert.equal(selected.status, 1, `${what}: refused`)
                assert.equal(selected.stdout, "", `${what}: nothing printed`)
                assert.ok(selected.stderr.includes(`${k(2)}.json`), `${what}: ${selected.stderr}`)
            }
        }
        // Control: an invalid file with a known, different attempt cannot be msg_target/0; the selection succeeds.
        const otherAttempt = JSON.parse(record("msg_target", 1))
        otherAttempt.sources.rows.push(null)
        await r1.put(`${k(2)}.json`, JSON.stringify(otherAttempt))
        const control = r1.run("cat", "--session", "ses_t11r1", "--message", "msg_target/0")
        assert.equal(control.status, 0, control.stderr)
        assert.equal(control.stdout, target)

        // R2: a plain and an archived copy of one key whose headers differ (another message, or another attempt)
        // are one key with divergent bytes: refused by message as by key, naming both copies.
        for (const [label, archived] of [
            ["message", record("msg_other", 0)],
            ["attempt", record("msg_target", 1)],
        ] as const) {
            const sessionId = `ses_t11r2${label}`
            const r2 = await setup(`cp081-t11r2-${label}`, sessionId, archived)
            await r2.put(`${k(0)}.json`, target)
            for (const selector of [["--message", "msg_target/0"], ["--key", k(0)]]) {
                const selected = r2.run("cat", "--session", sessionId, ...selector)
                assert.equal(selected.status, 1, `${label} ${selector[0]}: refused`)
                assert.equal(selected.stdout, "", `${label} ${selector[0]}: nothing printed`)
                assert.match(selected.stderr, /different bytes/, `${label} ${selector[0]}`)
                assert.ok(selected.stderr.includes(join(sessionId, `${k(0)}.json`)), selected.stderr)
                assert.ok(selected.stderr.includes(`.icmsnap:${k(0)}.json`), selected.stderr)
            }
        }
    })
    it("T-66: cap selection takes oldest whole days to 75%, preserves two days, and stays disjoint", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        const sessionId = "ses_t66"
        const snapshots: SnapshotFixture[] = []
        for (const day of ["04", "05", "06", "07", "08"]) {
            for (const hour of ["00", "12"]) {
                snapshots.push([
                    `2026-08-${day}T${hour}-00-00-000Z.json`,
                    Buffer.alloc(50, Number(day)),
                ])
            }
        }
        const paths = await createSession("step7-t66", sessionId, snapshots)
        const capGiB = 400 / GIB_BYTES
        const firstScan = await maintenance.scanSnapshotSession({
            logRoot: paths.root,
            sessionId,
            plainDays: 14,
            sessionCapGiB: capGiB,
            now: new Date("2026-08-08T23:59:00.000Z"),
        })
        const first = maintenance.selectSnapshotGeneration(firstScan)
        assert.ok(first !== null)
        assert.equal(first.trigger, "cap")
        assert.deepEqual(first.selectedDays, ["2026-08-04", "2026-08-05"])
        assert.deepEqual(first.protectedDays, ["2026-08-07", "2026-08-08"])
        assert.equal(first.capUnmet, false)
        for (const day of first.selectedDays) {
            assert.equal(
                first.candidates.filter((candidate) => candidate.name.startsWith(day)).length,
                2,
                `${day} is selected whole at scan time`,
            )
        }

        const forwardWrite = "2026-08-08T23-00-00-000Z.json"
        await writeFile(join(paths.sessionDirectory, forwardWrite), Buffer.alloc(0))
        const firstStage = await maintenance.createGenerationStagingDirectory(paths.root, sessionId)
        const firstDetach = await maintenance.detachFrozenSelection(first, firstStage)
        assert.equal(firstDetach.status, "detached")
        assert.equal(
            firstDetach.detached.some((candidate) => candidate.name === forwardWrite),
            false,
            "post-scan write is absent from the frozen triples",
        )
        const firstLogger = captureLogger()
        const firstArchive = await maintenance.archiveDetachedGeneration({
            logRoot: paths.root,
            contextDirectory: paths.contextDirectory,
            stagingDirectory: firstStage,
            sessionId,
            logger: firstLogger.logger,
        })
        if (firstArchive.status === "failed") {
            assert.fail(`${firstArchive.reason}: ${firstArchive.error}`)
        }
        assert.equal(
            firstArchive.archiveName,
            `${sessionId}.${first.candidates[0].name.slice(0, -5)}__${first.candidates.at(-1)?.name.slice(0, -5)}.icmsnap`,
        )
        const liveAfterFirst = (await readdir(paths.sessionDirectory)).filter(
            (name) => logPathsApi.parseSnapshotName(name) !== null,
        )
        assert.ok(liveAfterFirst.includes(forwardWrite))
        for (const candidate of first.candidates)
            assert.equal(liveAfterFirst.includes(candidate.name), false)
        assert.equal(
            liveAfterFirst.reduce(
                (total, name) => total + statSync(join(paths.sessionDirectory, name)).size,
                0,
            ),
            300,
            "scan-time bytes remaining are at the 75% target",
        )

        const readerDirectory = join(paths.root, "archive-reader")
        await maintenance.syncArchiveReaderFiles(readerDirectory)
        const extractedDirectory = join(paths.root, "t66-extracted")
        const extraction = runArchiveReader(join(readerDirectory, "read-archive.mjs"), [
            "extract",
            firstArchive.finalPath,
            extractedDirectory,
        ])
        assert.equal(extraction.status, 0, extraction.output)
        for (const candidate of first.candidates) {
            assert.deepEqual(
                await readFile(join(extractedDirectory, candidate.name)),
                snapshots.find(([name]) => name === candidate.name)?.[1],
            )
        }

        for (const day of ["09", "10"]) {
            for (const hour of ["00", "12"]) {
                await writeFile(
                    join(paths.sessionDirectory, `2026-08-${day}T${hour}-00-00-000Z.json`),
                    Buffer.alloc(50, Number(day)),
                )
            }
        }
        const secondScan = await maintenance.scanSnapshotSession({
            logRoot: paths.root,
            sessionId,
            plainDays: 14,
            sessionCapGiB: capGiB,
            now: new Date("2026-08-10T23:59:00.000Z"),
        })
        const second = maintenance.selectSnapshotGeneration(secondScan)
        assert.ok(second !== null)
        assert.equal(second.trigger, "cap")
        assert.deepEqual(second.selectedDays, ["2026-08-06", "2026-08-07"])
        assert.equal(
            second.candidates.some((candidate) =>
                first.candidates.some((prior) => prior.name === candidate.name),
            ),
            false,
            "later cap generation is disjoint",
        )
        const secondStage = await maintenance.createGenerationStagingDirectory(
            paths.root,
            sessionId,
        )
        assert.equal(
            (await maintenance.detachFrozenSelection(second, secondStage)).status,
            "detached",
        )
        const secondArchive = await maintenance.archiveDetachedGeneration({
            logRoot: paths.root,
            contextDirectory: paths.contextDirectory,
            stagingDirectory: secondStage,
            sessionId,
            logger: captureLogger().logger,
        })
        if (secondArchive.status === "failed") {
            assert.fail(`${secondArchive.reason}: ${secondArchive.error}`)
        }
        assert.notEqual(secondArchive.archiveName, firstArchive.archiveName)
        assert.equal(
            (await readdir(paths.contextDirectory)).filter(
                (name) => logPathsApi.parseArchiveName(name) !== null,
            ).length,
            2,
            "disjoint generations coexist",
        )

        await writeFile(
            join(paths.sessionDirectory, "2026-08-04T23-00-00-000Z.json"),
            Buffer.alloc(0),
        )
        assert.deepEqual(
            await maintenance.findPostScanDaySplits(first),
            ["2026-08-04"],
            "a post-scan backdated write is reported but never added to membership",
        )
    })

    it("T-67: cap disabled, two-day floor bound, and dormancy subsumption are fixed at scan", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        const sessionId = "ses_t67"
        const snapshots: SnapshotFixture[] = [
            ["2026-08-07T00-00-00-000Z.json", Buffer.alloc(200, 7)],
            ["2026-08-08T00-00-00-000Z.json", Buffer.alloc(200, 8)],
        ]
        const paths = await createSession("step7-t67", sessionId, snapshots)

        const disabled = await maintenance.scanSnapshotSession({
            logRoot: paths.root,
            sessionId,
            plainDays: 14,
            sessionCapGiB: 0,
            now: new Date("2026-08-08T12:00:00.000Z"),
        })
        assert.equal(disabled.trigger, "none")
        assert.equal(maintenance.selectSnapshotGeneration(disabled), null)

        const floorBound = await maintenance.scanSnapshotSession({
            logRoot: paths.root,
            sessionId,
            plainDays: 14,
            sessionCapGiB: 300 / GIB_BYTES,
            now: new Date("2026-08-08T12:00:00.000Z"),
        })
        const floorSelection = maintenance.selectSnapshotGeneration(floorBound)
        assert.ok(floorSelection !== null)
        assert.equal(floorSelection.trigger, "cap")
        assert.equal(
            floorSelection.candidates.length,
            0,
            "the protected two-day window is untouched",
        )
        assert.equal(floorSelection.capUnmet, true, "the unmet target is explicitly reported")

        const dormant = await maintenance.scanSnapshotSession({
            logRoot: paths.root,
            sessionId,
            plainDays: 1,
            sessionCapGiB: 300 / GIB_BYTES,
            now: new Date("2026-08-20T00:00:00.000Z"),
        })
        const dormantSelection = maintenance.selectSnapshotGeneration(dormant)
        assert.ok(dormantSelection !== null)
        assert.equal(dormant.trigger, "dormancy")
        assert.equal(dormantSelection.trigger, "dormancy")
        assert.equal(dormantSelection.candidates.length, snapshots.length)
        assert.equal(dormantSelection.capUnmet, false)
    })

    it("T-70: identity mismatch stops detach; the barrier honestly permits replacement transfer", async () => {
        const maintenance = await import("../lib/log-maintenance.js")

        async function seed(label: string): Promise<{
            paths: Awaited<ReturnType<typeof createSession>>
            selection: NonNullable<ReturnType<Maintenance["selectSnapshotGeneration"]>>
        }> {
            const sessionId = `ses_${label.replace(/[^a-z0-9]/g, "")}`
            const snapshots: SnapshotFixture[] = [
                ["2026-08-01T00-00-00-000Z.json", Buffer.alloc(100, 1)],
                ["2026-08-01T12-00-00-000Z.json", Buffer.alloc(100, 2)],
                ["2026-08-02T00-00-00-000Z.json", Buffer.alloc(100, 3)],
                ["2026-08-03T00-00-00-000Z.json", Buffer.alloc(100, 4)],
                ["2026-08-04T00-00-00-000Z.json", Buffer.alloc(100, 5)],
            ]
            const paths = await createSession(label, sessionId, snapshots)
            const scan = await maintenance.scanSnapshotSession({
                logRoot: paths.root,
                sessionId,
                plainDays: 14,
                sessionCapGiB: 400 / GIB_BYTES,
                now: new Date("2026-08-04T12:00:00.000Z"),
            })
            const selection = maintenance.selectSnapshotGeneration(scan)
            assert.ok(selection !== null)
            assert.equal(selection.trigger, "cap")
            assert.deepEqual(
                selection.candidates.map((candidate) => candidate.name),
                ["2026-08-01T00-00-00-000Z.json", "2026-08-01T12-00-00-000Z.json"],
            )
            return { paths, selection }
        }

        const first = await seed("step7-t70-first")
        const firstA = await maintenance.createGenerationStagingDirectory(
            first.paths.root,
            first.selection.scan.sessionId,
        )
        const firstB = await maintenance.createGenerationStagingDirectory(
            first.paths.root,
            first.selection.scan.sessionId,
        )
        assert.equal(
            (await maintenance.detachFrozenSelection(first.selection, firstA)).status,
            "detached",
        )
        const firstKey = first.selection.candidates[0].name
        const replacement = Buffer.from("replacement object after A vacated K")
        await atomicPublishReplacement(join(first.paths.sessionDirectory, firstKey), replacement)
        const mismatch = await maintenance.detachFrozenSelection(first.selection, firstB)
        assert.equal(mismatch.status, "recompute-required")
        assert.equal(mismatch.reason, "identity-mismatch")
        assert.equal(mismatch.detached.length, 0)
        assert.deepEqual(await readFile(join(first.paths.sessionDirectory, firstKey)), replacement)

        const barrier = await seed("step7-t70-barrier")
        const barrierA = await maintenance.createGenerationStagingDirectory(
            barrier.paths.root,
            barrier.selection.scan.sessionId,
        )
        const barrierB = await maintenance.createGenerationStagingDirectory(
            barrier.paths.root,
            barrier.selection.scan.sessionId,
        )
        const barrierKey = barrier.selection.candidates[0].name
        const barrierReplacement = Buffer.from("replacement transferred after B checked identity")
        let barrierRan = false
        const barrierResult = await maintenance.detachFrozenSelection(barrier.selection, barrierB, {
            afterIdentityCheck: async (_candidate, index) => {
                if (index !== 0 || barrierRan) return
                barrierRan = true
                assert.equal(
                    (await maintenance.detachFrozenSelection(barrier.selection, barrierA)).status,
                    "detached",
                )
                await atomicPublishReplacement(
                    join(barrier.paths.sessionDirectory, barrierKey),
                    barrierReplacement,
                )
            },
        })
        assert.equal(barrierRan, true)
        assert.equal(barrierResult.status, "recompute-required")
        assert.equal(barrierResult.reason, "source-vanished")
        assert.deepEqual(
            barrierResult.detached.map((candidate) => candidate.name),
            [barrierKey],
            "B may transfer the replacement after its check; step 7 does not claim prevention",
        )
        assert.deepEqual(await readFile(join(barrierB, barrierKey)), barrierReplacement)
    })

    it("C-36: a zero identity never compares equal — selection fails closed like readIdentity", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        // The 64-bit inode D-15 probed on the target volume, outside the safe
        // Number range — the reason these are BigInts at all.
        const real = { dev: 42n, ino: 34621422138024444n, birthNs: 1n }
        assert.equal(maintenance.frozenIdentityMatches(real, { ...real }), true)
        assert.equal(
            maintenance.frozenIdentityMatches(real, { ...real, ino: 34621422138024445n }),
            false,
        )
        assert.equal(maintenance.frozenIdentityMatches(real, { ...real, dev: 43n }), false)
        // The defect. Where a filesystem or runtime reports unavailable inode
        // identity as zero, two UNRELATED objects both carry ino 0n, and the
        // bare `!==` this replaces found them equal — so detach would rename an
        // object the frozen list never selected, and the sweep would archive
        // and reap it as if it had. `readIdentity` already fails closed here.
        assert.equal(
            maintenance.frozenIdentityMatches({ dev: 42n, ino: 0n, birthNs: 1n }, { dev: 42n, ino: 0n, birthNs: 1n }),
            false,
            "zero identity is unavailable identity, never established sameness",
        )
    })

    it("C-26: link EEXIST reconciles exact manifests and guarded cleanup removes only attempt-owned recovery", async () => {
        const snapshots: SnapshotFixture[] = [
            ["2026-07-08T00-00-00-000Z.json", Buffer.from("occupant K")],
            ["2026-07-08T01-00-00-000Z.json", Buffer.from("occupant L")],
        ]
        const fixture = await requirePublished(
            await archiveFixture("step7-c26", "ses_c26", snapshots),
        )

        const exactStage = await fixture.maintenance.createGenerationStagingDirectory(
            fixture.root,
            "ses_c26",
        )
        for (const [name, content] of snapshots) await writeFile(join(exactStage, name), content)
        const exact = await fixture.maintenance.archiveDetachedGeneration({
            logRoot: fixture.root,
            contextDirectory: fixture.contextDirectory,
            stagingDirectory: exactStage,
            sessionId: "ses_c26",
            logger: captureLogger().logger,
        })
        if (exact.status === "failed") assert.fail(`${exact.reason}: ${exact.error}`)
        assert.equal(exact.status, "already-published")
        assert.equal(exact.promotion.kind, "preexisting")

        // Seed the final-present/recovery-absent state that step 8 will later
        // reconcile, then collide with a different manifest at the same bounds.
        // Test-fixture unlink is not a production step-7 capability.
        await unlink(fixture.result.recoveryPath)
        const contenderStage = await fixture.maintenance.createGenerationStagingDirectory(
            fixture.root,
            "ses_c26",
        )
        const contender: SnapshotFixture[] = [
            [snapshots[0][0], Buffer.from("contender K differs")],
            [snapshots[1][0], Buffer.from("contender L differs")],
        ]
        for (const [name, content] of contender) {
            await writeFile(join(contenderStage, name), content)
        }
        const logger = captureLogger()
        const collision = await fixture.maintenance.archiveDetachedGeneration({
            logRoot: fixture.root,
            contextDirectory: fixture.contextDirectory,
            stagingDirectory: contenderStage,
            sessionId: "ses_c26",
            logger: logger.logger,
        })
        assert.equal(collision.status, "failed")
        if (collision.status !== "failed") assert.fail("expected publication collision")
        assert.equal(collision.reason, "publication-collision")
        assert.equal(collision.promotion.kind, "createdByThisAttempt")
        assert.equal(
            existsSync(collision.recoveryPath ?? ""),
            false,
            "captured dev/ino authorizes cleanup of this attempt's prepublication name",
        )
        assert.equal(existsSync(collision.finalPath ?? ""), true, "the occupant final is untouched")
        assert.equal(
            existsSync(collision.tempPath ?? ""),
            false,
            "successful promotion removed the redundant temp name before publication collided",
        )
        for (const [name, content] of contender) {
            assert.deepEqual(await readFile(join(contenderStage, name)), content)
        }
    })

    it("C-36: interior duplicate detection uses header indexes and fails before publication", async () => {
        const originalSnapshots: SnapshotFixture[] = [
            ["2026-07-07T00-00-00-000Z.json", Buffer.from("original K")],
            ["2026-07-07T01-00-00-000Z.json", Buffer.from("original L")],
        ]
        const fixture = await requirePublished(
            await archiveFixture("step7-c36", "ses_c36", originalSnapshots),
        )

        // Damage only the compressed payload of the existing archive. The
        // duplicate check must still succeed from its uncompressed header and
        // therefore proves it did not decompress the old payload.
        const existing = await open(fixture.result.finalPath, "r+")
        try {
            const { payloadOffset } = await fixture.maintenance.readArchiveHeaderIndex(
                fixture.result.finalPath,
            )
            await existing.truncate(payloadOffset + 1)
        } finally {
            await existing.close()
        }

        const secondStage = await fixture.maintenance.createGenerationStagingDirectory(
            fixture.root,
            "ses_c36",
        )
        const secondSnapshots: SnapshotFixture[] = [
            [originalSnapshots[0][0], Buffer.from("replacement K")],
            ["2026-07-07T02-00-00-000Z.json", Buffer.from("new M")],
        ]
        for (const [name, content] of secondSnapshots) {
            await writeFile(join(secondStage, name), content)
        }
        const logger = captureLogger()
        const second = await fixture.maintenance.archiveDetachedGeneration({
            logRoot: fixture.root,
            contextDirectory: fixture.contextDirectory,
            stagingDirectory: secondStage,
            sessionId: "ses_c36",
            logger: logger.logger,
        })
        assert.equal(second.status, "failed")
        if (second.status !== "failed") assert.fail("duplicate generation should fail closed")
        assert.equal(second.reason, "duplicate-frame-name")
        assert.match(second.error, new RegExp(originalSnapshots[0][0]))
        assert.equal(
            (await readdir(fixture.contextDirectory)).filter(
                (name) => logPathsApi.parseArchiveName(name) !== null,
            ).length,
            1,
            "no second final is published",
        )
        for (const [name, content] of secondSnapshots) {
            assert.deepEqual(await readFile(join(secondStage, name)), content)
        }
    })
})

describe("CP-044 step 8 — reap, expiry, and the sweeper", () => {
    type Maintenance = typeof import("../lib/log-maintenance.js")
    type ActivityBlock = import("../lib/log-maintenance.js").ActivityBlock
    type SweepSummary = import("../lib/log-maintenance.js").SweepSummary
    type RetentionPolicy = import("../lib/log-maintenance.js").SnapshotRetentionPolicy

    const DAY_MS = 24 * 60 * 60 * 1000
    let corpusCounter = 0

    interface Corpus {
        maintenance: Maintenance
        root: string
        contextDirectory: string
        stagingRoot: string
    }

    interface SweepRun {
        summary: SweepSummary
        channel: string[]
        info: { message: string; data?: unknown }[]
        errors: { message: string; data?: unknown }[]
    }

    function keyAt(instant: Date): string {
        return logPathsApi.formatSnapshotKey(instant)
    }

    function daysBefore(now: Date, days: number): Date {
        return new Date(now.getTime() - days * DAY_MS)
    }

    async function makeCorpus(label: string): Promise<Corpus> {
        const maintenance = await import("../lib/log-maintenance.js")
        const root = join(TEST_ROOT, `sweep-${++corpusCounter}-${label}`)
        const contextDirectory = join(root, "context")
        await mkdir(contextDirectory, { recursive: true })
        return { maintenance, root, contextDirectory, stagingRoot: join(root, "staging") }
    }

    async function addSession(
        corpus: Corpus,
        sessionId: string,
        keys: readonly string[],
        body = (key: string) => Buffer.from(`{"key":"${key}"}`),
    ): Promise<string> {
        const directory = join(corpus.contextDirectory, sessionId)
        await mkdir(directory, { recursive: true })
        for (const key of keys) await writeFile(join(directory, `${key}.json`), body(key))
        return directory
    }

    // ---- C-37: the expiry fixture helpers, single-homed -------------------
    // Every expiry-dependent test invokes one of these EXPLICITLY at the
    // fixture, so the discriminant is executable rather than inherited from
    // prose. An expiry-capable fixture that seeds no block must expire nothing.

    /** One active day per calendar day across the span — the default fixture. */
    function seedContinuousActivityClock(lastKey: string, now: Date): ActivityBlock {
        const start = Date.parse(`${lastKey.slice(0, 10)}T00:00:00.000Z`)
        const end = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`)
        const log: { date: string; day: number }[] = []
        for (let stamp = start; stamp <= end; stamp += DAY_MS) {
            log.push({ date: new Date(stamp).toISOString().slice(0, 10), day: log.length + 1 })
        }
        assert.ok(log.length > 0, "continuous clock fixture must span at least one day")
        return {
            activityDay: log.length,
            lastObservedDate: log[log.length - 1].date,
            floorDay: log[0].day,
            log,
        }
    }

    /** Explicit, deliberately sparse active dates — T-64 and T-68's second seed. */
    function seedSparseActivityClock(dates: readonly string[]): ActivityBlock {
        const log = dates.map((date, index) => ({ date, day: index + 1 }))
        return {
            activityDay: log.length,
            lastObservedDate: log[log.length - 1].date,
            floorDay: log[0].day,
            log,
        }
    }

    type ClockFault =
        | "non-ascending-date"
        | "duplicate-date"
        | "non-ascending-day"
        | "interior-day-jump"
        | "impossible-calendar-date"
        | "floor-mismatch"
        | "tail-date-mismatch"
        | "tail-day-mismatch"
        | "future-observation"

    /** One structural violation per fault — T-65 and T-69. */
    function seedFaultedActivityClock(fault: ClockFault, now: Date): unknown {
        const healthy = seedContinuousActivityClock(keyAt(daysBefore(now, 60)), now)
        const log = healthy.log.map((entry) => ({ ...entry }))
        switch (fault) {
            case "non-ascending-date":
                log[2] = { ...log[2], date: log[0].date < log[1].date ? "2000-01-01" : log[2].date }
                return { ...healthy, log }
            case "duplicate-date":
                log[2] = { ...log[2], date: log[1].date }
                return { ...healthy, log }
            case "non-ascending-day":
                log[2] = { ...log[2], day: log[1].day }
                return { ...healthy, log }
            case "interior-day-jump": {
                // Otherwise fully coherent: dates ascend, days ascend, floorDay
                // equals log[0].day, lastObservedDate equals the tail date, and
                // the tail day equals activityDay. Every Revision-17 predicate
                // passes. Only "adjacent retained checkpoints increase by
                // exactly one" rejects it — and without that rule the jump
                // inflates `activityDay − dayAt(date)` for every older
                // generation, which is an arbitrarily large activity age.
                const jumped = log.map((entry, index) =>
                    index >= 2 ? { ...entry, day: entry.day + 7 } : entry,
                )
                return { ...healthy, log: jumped, activityDay: jumped[jumped.length - 1].day }
            }
            case "impossible-calendar-date": {
                // Lexically ordered between 2026-06-30 and 2026-07-02, so the
                // ascending predicates cannot see it. June has 30 days.
                const index = log.findIndex((entry) => entry.date === "2026-07-01")
                assert.ok(index > 0, "the continuous fixture spans 2026-07-01")
                log[index] = { ...log[index], date: "2026-06-31" }
                return { ...healthy, log }
            }
            case "floor-mismatch":
                return { ...healthy, log, floorDay: log[0].day + 1 }
            case "tail-date-mismatch":
                return { ...healthy, log, lastObservedDate: "1999-12-31" }
            case "tail-day-mismatch":
                return { ...healthy, log, activityDay: healthy.activityDay + 7 }
            case "future-observation": {
                const future = new Date(now.getTime() + 5 * DAY_MS).toISOString().slice(0, 10)
                log[log.length - 1] = { ...log[log.length - 1], date: future }
                return { ...healthy, log, lastObservedDate: future }
            }
        }
    }

    async function seedState(corpus: Corpus, patch: Record<string, unknown>): Promise<void> {
        const current = await corpus.maintenance.loadSweepState(corpus.root)
        await writeFile(
            corpus.maintenance.sweepStatePath(corpus.root),
            JSON.stringify({ ...current, ...patch }, null, 2),
            "utf8",
        )
    }

    async function sweep(
        corpus: Corpus,
        options: {
            now: Date
            retention?: Partial<RetentionPolicy>
            hooks?: Parameters<Maintenance["runMaintenanceSweep"]>[0]["hooks"]
            verifier?: Parameters<Maintenance["runMaintenanceSweep"]>[0]["verifier"]
        },
    ): Promise<SweepRun> {
        const channel: string[] = []
        const info: { message: string; data?: unknown }[] = []
        const errors: { message: string; data?: unknown }[] = []
        const summary = await corpus.maintenance.runMaintenanceSweep({
            logger: {
                info: (message, data) => info.push({ message, data }),
                error: (message, data) => errors.push({ message, data }),
            },
            logRoot: corpus.root,
            retention: {
                plainDays: 14,
                retainDays: 45,
                sweepIntervalHours: 0,
                sessionCapGiB: 0,
                ...options.retention,
            },
            clock: () => options.now,
            channel: (line) => channel.push(line),
            scheduleHeartbeat: false,
            hooks: options.hooks,
            verifier: options.verifier,
        })
        return { summary, channel, info, errors }
    }

    async function archiveNames(corpus: Corpus): Promise<string[]> {
        return (await readdir(corpus.contextDirectory))
            .filter((name) => logPathsApi.parseArchiveName(name) !== null)
            .sort()
    }

    async function recoveryNames(corpus: Corpus): Promise<string[]> {
        return (await readdir(corpus.contextDirectory)).filter((name) => name.endsWith(".verified")).sort()
    }

    // ---- The activity clock ------------------------------------------------

    it("T-69: every structural predicate invalidates the whole block before a value is used", async () => {
        const now = new Date("2026-08-01T00:00:00.000Z")
        const maintenance = await import("../lib/log-maintenance.js")
        const faults: ClockFault[] = [
            "non-ascending-date",
            "duplicate-date",
            "non-ascending-day",
            "interior-day-jump",
            "impossible-calendar-date",
            "floor-mismatch",
            "tail-date-mismatch",
            "tail-day-mismatch",
            "future-observation",
        ]
        for (const fault of faults) {
            const state = maintenance.validateActivityBlock(seedFaultedActivityClock(fault, now), now)
            assert.equal(state.status, "invalid", `${fault} must invalidate the block`)
        }
        // The test cannot pass by rejecting everything.
        const healthy = seedContinuousActivityClock(keyAt(daysBefore(now, 60)), now)
        const accepted = maintenance.validateActivityBlock(healthy, now)
        assert.equal(accepted.status, "valid")
        assert.equal(maintenance.validateActivityBlock(undefined, now).status, "absent")
    })

    it("T-65: every clock failure defers expiry and none advances it", async () => {
        const now = new Date("2026-08-01T00:00:00.000Z")
        const lastKey = keyAt(daysBefore(now, 60))

        async function corpusThatWouldExpire(label: string): Promise<Corpus> {
            const corpus = await makeCorpus(label)
            await addSession(corpus, "ses_expiry", [lastKey])
            await seedState(corpus, { activity: seedContinuousActivityClock(lastKey, now) })
            // Sweep 1 archives it; a generation archived on a sweep is never
            // expired by that same sweep (D-16).
            await sweep(corpus, { now })
            assert.equal((await archiveNames(corpus)).length, 1, `${label}: archive exists`)
            return corpus
        }

        // Control: a healthy clock DOES expire it, so each seed below is a
        // deferral rather than a fixture that could never have expired.
        const control = await corpusThatWouldExpire("clock-control")
        const controlRun = await sweep(control, { now })
        assert.equal(controlRun.summary.expired, 1)
        assert.deepEqual(await archiveNames(control), [])

        // (a) absent
        const absent = await corpusThatWouldExpire("clock-absent")
        await seedState(absent, { activity: undefined })
        await writeFile(
            absent.maintenance.sweepStatePath(absent.root),
            JSON.stringify({ lastCompletedAt: undefined }, null, 2),
            "utf8",
        )
        const absentRun = await sweep(absent, { now })
        assert.equal(absentRun.summary.expired, 0)
        assert.equal((await archiveNames(absent)).length, 1)

        // (a2) absent state that CAN rebuild a qualifying clock in the same
        // sweep — the schedule (a) alone cannot reach. `corpusThatWouldExpire`
        // reaps its only snapshot, so the rebuild folds zero observable dates
        // and yields a null block: (a) therefore defers because the block is
        // null, never because the status is "absent", and a build that treats
        // "absent" as usable passes it. Here 46 live active dates spanning the
        // archive's own `<lastKey>` date make the fresh fold resolve that date
        // to activityAge 45 ≥ retainDays, so a first sweep after the state file
        // is lost would expire the archive on a clock it just invented.
        const rebuildable = await corpusThatWouldExpire("clock-absent-rebuildable")
        await writeFile(
            rebuildable.maintenance.sweepStatePath(rebuildable.root),
            JSON.stringify({}, null, 2),
            "utf8",
        )
        const spanStart = Date.parse(`${lastKey.slice(0, 10)}T00:00:00.000Z`)
        await addSession(
            rebuildable,
            "ses_observable",
            Array.from({ length: 46 }, (_unused, offset) =>
                keyAt(new Date(spanStart + offset * DAY_MS)),
            ),
        )
        const rebuildableRun = await sweep(rebuildable, { now })
        assert.equal(
            rebuildableRun.summary.expired,
            0,
            "an absent clock must never authorize expiry from a same-sweep rebuild",
        )
        assert.deepEqual(
            (await archiveNames(rebuildable)).filter((name) => name.startsWith("ses_expiry.")).length,
            1,
            "the archive whose age only a rebuilt clock could resolve is retained",
        )

        // (b) truncated / unreadable
        const truncated = await corpusThatWouldExpire("clock-truncated")
        await writeFile(
            truncated.maintenance.sweepStatePath(truncated.root),
            '{"activity": {"activityDay": 4',
            "utf8",
        )
        const truncatedRun = await sweep(truncated, { now })
        assert.equal(truncatedRun.summary.expired, 0)
        assert.equal((await archiveNames(truncated)).length, 1)

        // (c) genuine lost update — stale but internally consistent
        const stale = await corpusThatWouldExpire("clock-stale")
        const rolledBack = seedContinuousActivityClock(lastKey, daysBefore(now, 30))
        await seedState(stale, { activity: rolledBack })
        const staleRun = await sweep(stale, { now })
        assert.equal(staleRun.summary.expired, 0, "an under-counting clock defers expiry")
        assert.equal((await archiveNames(stale)).length, 1)

        // (d) incoherent — activityDay rolled back while the log tail stands
        const incoherent = await corpusThatWouldExpire("clock-incoherent")
        const healthy = seedContinuousActivityClock(lastKey, now)
        await seedState(incoherent, {
            activity: { ...healthy, activityDay: healthy.activityDay - 10 },
        })
        const incoherentRun = await sweep(incoherent, { now })
        assert.equal(incoherentRun.summary.expired, 0)
        assert.equal((await archiveNames(incoherent)).length, 1)
        assert.ok(
            incoherentRun.channel.some((line) => /structurally invalid/.test(line)),
            "an incoherent block is reported on the debug-independent channel",
        )

        // (e) below the floor — the Revision 16 data-loss schedule, seeded directly
        const belowFloor = await makeCorpus("clock-below-floor")
        const backdated = keyAt(new Date("2026-01-02T00:00:00.000Z"))
        await addSession(belowFloor, "ses_backdated", [backdated])
        const floorStart = new Date("2026-06-15T00:00:00.000Z")
        const healthyLog = seedContinuousActivityClock(keyAt(floorStart), now)
        assert.ok(
            healthyLog.activityDay - healthyLog.floorDay >= 45,
            "the seeded log satisfies the Revision 16 'provable lower bound' it wrongly trusted",
        )
        await seedState(belowFloor, { activity: healthyLog })
        await sweep(belowFloor, { now })
        assert.equal((await archiveNames(belowFloor)).length, 1)
        const belowFloorRun = await sweep(belowFloor, { now })
        assert.equal(
            belowFloorRun.summary.expired,
            0,
            "a below-floor date is unresolved, not old — a Revision 16 build deletes this",
        )
        assert.equal((await archiveNames(belowFloor)).length, 1)
    })

    it("T-68: expiry is a conjunction of activity and wall age, never max over the two", async () => {
        const evaluateAt = new Date("2026-02-15T00:00:00.001Z")
        const lastKey = "2026-01-01T23-59-59-999Z"
        const maintenance = await import("../lib/log-maintenance.js")

        // Counting dates outruns elapsed time: 45 active days against 44.000 wall days.
        const block = seedContinuousActivityClock(lastKey, evaluateAt)
        const resolved = maintenance.resolveActivityAge(block, "2026-01-01")
        assert.equal(resolved.status, "resolved")
        if (resolved.status !== "resolved") assert.fail("activity age must resolve")
        assert.equal(resolved.activityAge, 45)
        const wallAge =
            (evaluateAt.getTime() - logPathsApi.snapshotKeyToInstantMs(lastKey)) / DAY_MS
        assert.ok(wallAge > 44 && wallAge < 44.001, `wall age is ~44.000 days, got ${wallAge}`)

        // Seed 1: activity age has reached retainDays, the wall conjunct has not.
        const first = await makeCorpus("conjunct-wall")
        await addSession(first, "ses_conj", [lastKey])
        await seedState(first, { activity: block })
        await sweep(first, { now: evaluateAt })
        assert.equal((await archiveNames(first)).length, 1)
        const held = await sweep(first, { now: evaluateAt })
        assert.equal(held.summary.expired, 0, "the unmet wall conjunct holds the archive")
        assert.equal((await archiveNames(first)).length, 1)

        const past = new Date("2026-02-16T00:00:00.001Z")
        await seedState(first, { activity: seedContinuousActivityClock(lastKey, past) })
        const expired = await sweep(first, { now: past })
        assert.equal(expired.summary.expired, 1, "both conjuncts met, so it expires")
        assert.deepEqual(await archiveNames(first), [])

        // Seed 2 — the one that catches the inverted formula: wall age is far
        // past retainDays while activity age is not. `max` expires this.
        const second = await makeCorpus("conjunct-activity")
        const sparseKey = keyAt(new Date("2026-01-01T00:00:00.000Z"))
        await addSession(second, "ses_sparse", [sparseKey])
        await seedState(second, {
            activity: seedSparseActivityClock([
                "2026-01-01",
                "2026-01-20",
                "2026-02-08",
                "2026-02-14",
            ]),
        })
        await sweep(second, { now: evaluateAt })
        assert.equal((await archiveNames(second)).length, 1)
        const sparseRun = await sweep(second, { now: evaluateAt })
        assert.equal(
            sparseRun.summary.expired,
            0,
            "sparse activity defers expiry although wall age is 45 days — a max build deletes this",
        )
        assert.equal((await archiveNames(second)).length, 1)
    })

    it("T-64: a 90-day dormant directory archives, survives the next sweep, and expires only on activity", async () => {
        const now = new Date("2026-08-01T00:00:00.000Z")
        const corpus = await makeCorpus("dormancy-clock")
        const lastKey = keyAt(daysBefore(now, 90))
        await addSession(corpus, "ses_dormant", [keyAt(daysBefore(now, 91)), lastKey])
        // A handful of active days across a 90-day span.
        await seedState(corpus, {
            activity: seedSparseActivityClock([
                lastKey.slice(0, 10),
                "2026-06-01",
                "2026-07-01",
                "2026-07-31",
            ]),
        })

        const first = await sweep(corpus, { now })
        assert.equal(first.summary.archived, 1, "a dormant directory archives normally")
        assert.equal((await archiveNames(corpus)).length, 1)

        const second = await sweep(corpus, { now })
        assert.equal(
            second.summary.expired,
            0,
            "archive on one sweep, delete on the next is exactly the Revision 15 failure",
        )
        assert.equal((await archiveNames(corpus)).length, 1)

        // Advance the clock by activity rather than by wall time.
        const later = new Date("2026-09-30T00:00:00.000Z")
        await seedState(corpus, { activity: seedContinuousActivityClock(lastKey, later) })
        const third = await sweep(corpus, { now: later })
        assert.equal(third.summary.expired, 1, "expiry follows the activity clock reaching retainDays")
        assert.deepEqual(await archiveNames(corpus), [])
    })

    it("D-14/§5.3.7 row 1: a recovery join proves name→bytes before REAP; same-attempt is unchanged", async () => {
        const now = new Date("2026-08-01T00:00:00.000Z")
        // 30 and 29 days: dormant (> plainDays 14) but nowhere near retainDays,
        // so this fixture exercises reconciliation with expiry held out of it.
        const keyK = keyAt(daysBefore(now, 30))
        const keyL = keyAt(daysBefore(now, 29))
        const archivedBody = (key: string) => Buffer.from(`{"archived":"${key}"}`)

        // Sweep 1 is the SAME-ATTEMPT path: this run detaches, hashes, archives
        // and reaps its own objects, so the name → bytes binding is one it
        // established itself. Nothing here may regress — that is the half a
        // check scoped too widely would break.
        async function publishedCorpus(label: string): Promise<Corpus> {
            const corpus = await makeCorpus(label)
            await addSession(corpus, "ses_join", [keyK, keyL], archivedBody)
            await seedState(corpus, { activity: seedContinuousActivityClock(keyK, now) })
            const run = await sweep(corpus, { now })
            assert.equal(run.summary.archived, 1, `${label}: the generation publishes`)
            assert.equal(run.summary.reaped, 1, `${label}: the same-attempt reap still runs`)
            assert.deepEqual(
                await readdir(corpus.stagingRoot).catch(() => []),
                [],
                `${label}: staging is clear`,
            )
            return corpus
        }

        // The schedule, seeded at the state it leaves behind. B froze K; A
        // detached it and vacated the pathname; a backward-clock producer
        // republished a DIFFERENT object at K; B's authorised rename transferred
        // that replacement into B's staging (T-70 asserts exactly this transfer
        // is permitted); A published the archive holding the original K; B
        // crashed before archiving. The next sweep inherits a valid archive
        // whose manifest names K, and a staging object named K that was never
        // in it.
        const foreign = await publishedCorpus("join-foreign")
        const foreignStaging = await foreign.maintenance.createGenerationStagingDirectory(
            foreign.root,
            "ses_join",
        )
        const replacement = Buffer.from(`{"replacement":"published at K after A vacated it"}`)
        await writeFile(join(foreignStaging, `${keyK}.json`), replacement)

        const foreignRun = await sweep(foreign, { now })
        assert.equal(foreignRun.summary.reaped, 0, "bytes the archive does not hold are never reaped")
        assert.deepEqual(
            await readFile(join(foreignStaging, `${keyK}.json`)),
            replacement,
            "the surviving original is retained intact — it is the only copy of its bytes",
        )
        assert.ok(
            foreignRun.errors.some((entry) => /diverge from the archived frame/.test(entry.message)),
            "the divergence is quarantined and reported, naming the cause",
        )
        assert.equal(
            (await archiveNames(foreign)).length,
            1,
            "a quarantined generation is not expiry-eligible, so its archive stands too",
        )

        // The liveness half: a genuine crash-recovery join, where the staging
        // objects ARE the archived bytes, must still reap. A check that refused
        // every recovery join would be safe and useless.
        const genuine = await publishedCorpus("join-genuine")
        const genuineStaging = await genuine.maintenance.createGenerationStagingDirectory(
            genuine.root,
            "ses_join",
        )
        await writeFile(join(genuineStaging, `${keyK}.json`), archivedBody(keyK))
        const genuineRun = await sweep(genuine, { now })
        assert.equal(genuineRun.summary.reaped, 1, "a matching recovery join reaps normally")
        assert.deepEqual(await readdir(genuine.stagingRoot).catch(() => []), [])
        assert.equal((await archiveNames(genuine)).length, 1)
    })

    it("§5.3.7 postcondition 1: a failed pair invariant retains the originals instead of reaping", async () => {
        const now = new Date("2026-08-01T00:00:00.000Z")
        const keyK = keyAt(daysBefore(now, 30))
        const keyL = keyAt(daysBefore(now, 29))
        const body = (key: string) => Buffer.from(`{"archived":"${key}"}`)

        const corpus = await makeCorpus("pair-invariant-failed")
        await addSession(corpus, "ses_pair", [keyK, keyL], body)
        await seedState(corpus, { activity: seedContinuousActivityClock(keyK, now) })
        assert.equal((await sweep(corpus, { now })).summary.archived, 1)
        const [archive] = await archiveNames(corpus)
        const generation = archive.slice(0, -".icmsnap".length)

        // A genuine recovery join — the staged bytes ARE the archived bytes —
        // so the digest check passes and the reap gate is actually reached.
        const staging = await corpus.maintenance.createGenerationStagingDirectory(
            corpus.root,
            "ses_pair",
        )
        await writeFile(join(staging, `${keyK}.json`), body(keyK))

        // Occupy the recovery pathname with something whose identity is not a
        // regular file, so postcondition 1 can neither confirm it nor take the
        // guarded wrong-object repair. Its result was discarded, and the reap
        // ran anyway — destroying the redundancy D-15 exists to hold across
        // exactly this window.
        const recoveryPath = join(corpus.contextDirectory, `${generation}.verified`)
        await rm(recoveryPath, { force: true })
        await mkdir(recoveryPath, { recursive: true })

        const run = await sweep(corpus, { now })
        assert.equal(run.summary.reaped, 0, "no reap while D-15's recovery name cannot be established")
        assert.deepEqual(
            await readFile(join(staging, `${keyK}.json`)),
            body(keyK),
            "the detached original survives the window it was meant to be protected across",
        )
        assert.ok(
            run.errors.some((entry) => /pair invariant/.test(entry.message)),
            "and the failure is reported rather than absorbed",
        )
    })

    it("T-76: the indexed identity is the object the manifest was read out of, not the name's later occupant", async () => {
        // The head of the property. A grant is only as honest as its
        // acquisition: an entry pairing object X's manifest with object Y's
        // identity is already false before any consumer sees it, and every
        // downstream identity check then faithfully confirms Y.
        const now = new Date("2026-08-01T00:00:00.000Z")
        const firstKey = keyAt(daysBefore(now, 31))
        const lastKey = keyAt(daysBefore(now, 30))

        const corpus = await makeCorpus("index-identity-atomic")
        await addSession(corpus, "ses_idx", [firstKey, lastKey])
        await seedState(corpus, { activity: seedContinuousActivityClock(firstKey, now) })
        assert.equal((await sweep(corpus, { now })).summary.archived, 1)

        const [archiveName] = await archiveNames(corpus)
        const archivePath = join(corpus.contextDirectory, archiveName)
        const original = await corpus.maintenance.readIdentity(archivePath)
        assert.ok(original !== null, "the published archive has a readable identity")

        // The barrier stands exactly where the two pathname resolutions were
        // interleaved: the header has been read, the entry has not been built.
        // The replacement is byte-identical, so *identity is the only thing that
        // changes* — nothing else in the entry can carry the assertion.
        let replaced = false
        const index = await corpus.maintenance.indexContextArtifacts(
            corpus.root,
            corpus.contextDirectory,
            {
                afterHeaderRead: async (path) => {
                    if (replaced || path !== archivePath) return
                    replaced = true
                    const bytes = await readFile(path)
                    await unlink(path)
                    await writeFile(path, bytes)
                },
            },
        )
        assert.ok(replaced, "the barrier fired on the archive under test")

        const successor = await corpus.maintenance.readIdentity(archivePath)
        assert.ok(successor !== null)
        assert.equal(
            corpus.maintenance.sameIncarnation(original, successor),
            false,
            "the fixture really did reoccupy the name with a different object",
        )

        const generation = archiveName.slice(0, -".icmsnap".length)
        const entry = index.finals.get(generation)
        assert.ok(entry !== undefined && entry.manifest !== null, "the manifest was read")
        assert.equal(
            corpus.maintenance.sameIncarnation(entry.identity, original),
            true,
            "the recorded identity names the object the manifest came out of",
        )
        assert.equal(
            corpus.maintenance.sameIncarnation(entry.identity, successor),
            false,
            "and never the object that took the pathname afterwards",
        )
        // This entry is what the expiry grant is built from, so a false pair
        // here is what T-9 ABA's object binding would then faithfully confirm.
    })

    it("T-77: the archive verified before a REAP must still be the archive published at it", async () => {
        // The middle of the property. Row 1 reads a manifest, verifies the
        // archive it came from, and proves its surviving originals against it —
        // all by pathname. Nothing carried *which archive* that was into the
        // pair check and the reap.
        const now = new Date("2026-08-01T00:00:00.000Z")
        const keyK = keyAt(daysBefore(now, 30))
        const keyL = keyAt(daysBefore(now, 29))
        const body = (key: string) => Buffer.from(`{"archived":"${key}"}`)

        // A successor for the SAME generation: identical bounds, identical
        // frame names, different frame bytes. Publishing it at the
        // bounds-derived pathname is the ordinary expire-then-republish
        // schedule, and it is a fully valid archive — the reap is not stopped
        // by anything about the successor itself.
        const donor = await makeCorpus("verify-reap-successor")
        await addSession(donor, "ses_bind", [keyK, keyL], (key) =>
            Buffer.from(`{"successor":"${key}"}`),
        )
        await seedState(donor, { activity: seedContinuousActivityClock(keyK, now) })
        assert.equal((await sweep(donor, { now })).summary.archived, 1)
        const [donorName] = await archiveNames(donor)
        const successorBytes = await readFile(join(donor.contextDirectory, donorName))

        const corpus = await makeCorpus("verify-reap-binding")
        await addSession(corpus, "ses_bind", [keyK, keyL], body)
        await seedState(corpus, { activity: seedContinuousActivityClock(keyK, now) })
        assert.equal((await sweep(corpus, { now })).summary.archived, 1)
        const [archiveName] = await archiveNames(corpus)
        assert.equal(archiveName, donorName, "the successor really does take the same name")
        const finalPath = join(corpus.contextDirectory, archiveName)
        const generation = archiveName.slice(0, -".icmsnap".length)
        const recoveryPath = join(corpus.contextDirectory, `${generation}.verified`)
        const verified = await corpus.maintenance.readIdentity(finalPath)
        assert.ok(verified !== null)

        // A genuine crash-recovery join — the staged bytes ARE the archived
        // bytes — so the digest proof passes and the reap gate is truly reached.
        const staging = await corpus.maintenance.createGenerationStagingDirectory(
            corpus.root,
            "ses_bind",
        )
        await writeFile(join(staging, `${keyK}.json`), body(keyK))

        // The barrier: the first `checking` beat that follows an `archiving`
        // beat is `applyPublishedRow`'s own, between full verification and the
        // pair check. Reconciliation runs before step 3, so no earlier
        // `archiving` beat exists in this sweep.
        let seenArchiving = false
        let swapped = false
        const run = await sweep(corpus, {
            now,
            hooks: {
                afterPhase: async (phase) => {
                    if (phase === "archiving") seenArchiving = true
                    if (phase !== "checking" || !seenArchiving || swapped) return
                    swapped = true
                    await unlink(finalPath)
                    await writeFile(finalPath, successorBytes)
                },
            },
        })
        assert.ok(swapped, "the barrier fired between verification and the pair check")

        const published = await corpus.maintenance.readIdentity(finalPath)
        assert.equal(
            corpus.maintenance.sameIncarnation(verified, published),
            false,
            "the fixture really did replace the verified archive",
        )
        assert.equal(
            run.summary.reaped,
            0,
            "no reap once the archive verified for it is no longer the one published",
        )
        assert.deepEqual(
            await readFile(join(staging, `${keyK}.json`)),
            body(keyK),
            "the detached original survives — no published archive holds its bytes",
        )
        assert.ok(
            run.errors.some((entry) => /not the archive that was verified/.test(entry.message)),
            "and the mismatch is reported rather than absorbed",
        )
        // The same binding protects the pair repair, which would otherwise
        // unlink the verified archive's recovery name and re-link the
        // successor's — destroying D-15's redundancy in D-15's own window.
        assert.equal(
            corpus.maintenance.sameIncarnation(
                await corpus.maintenance.readIdentity(recoveryPath),
                verified,
            ),
            true,
            "D-15's recovery name still names the archive that was verified",
        )
    })

    it("§5.3.7 postcondition 1: a past-retention generation that will NOT expire is still paired", async () => {
        // The discriminator for the removed age-only exception. `isPastRetention`
        // is age alone, while actual expiry additionally requires that no
        // manifest member survives unreaped — a condition computed later in the
        // sweep and unavailable to postcondition 1. Here the two disagree: the
        // generation is 60 days old against retainDays 45, so an age-only
        // predicate reads "expiry in progress", but an unattributable staging
        // survivor holds expiry off indefinitely. Skipping restoration on that
        // predicate leaves the generation final-only for as long as it is held
        // back — no D-15 redundancy in exactly the window D-15 exists to cover.
        const now = new Date("2026-08-01T00:00:00.000Z")
        const lastKey = keyAt(daysBefore(now, 60))

        const corpus = await makeCorpus("pair-absent-copy-past-retention")
        await addSession(corpus, "ses_f5", [lastKey])
        await seedState(corpus, { activity: seedContinuousActivityClock(lastKey, now) })
        assert.equal((await sweep(corpus, { now })).summary.archived, 1)
        const [archive] = await archiveNames(corpus)
        const generation = archive.slice(0, -".icmsnap".length)

        const malformed = join(corpus.stagingRoot, "ses_f5")
        await mkdir(malformed, { recursive: true })
        await writeFile(join(malformed, `${lastKey}.json`), Buffer.from("unattributed survivor"))

        const recoveryPath = join(corpus.contextDirectory, `${generation}.verified`)
        await rm(recoveryPath, { force: true })

        const run = await sweep(corpus, { now })
        assert.equal(run.summary.expired, 0, "the generation is held back, not expiring")
        assert.equal((await archiveNames(corpus)).length, 1, "so its final still stands")
        assert.ok(
            existsSync(recoveryPath),
            "and postcondition 1 restored the pair rather than skipping on age",
        )
        assert.deepEqual(
            await readFile(recoveryPath),
            await readFile(join(corpus.contextDirectory, archive)),
            "the restored copy is a second name for this final",
        )

        // The hold is not a one-sweep delay. Nothing reads an unparseable
        // staging directory's children, so the survivor never clears and the
        // generation stays non-expirable indefinitely — which is what makes the
        // skipped repair a permanent absence of redundancy rather than a
        // deferred one, and why it is correlated with stuck generations rather
        // than independent of them.
        await rm(recoveryPath, { force: true })
        const again = await sweep(corpus, { now })
        assert.equal(again.summary.expired, 0, "still held back on the next sweep")
        assert.ok(existsSync(recoveryPath), "and repaired again, every sweep it is held")
    })

    it("§5.3.7 postcondition 1: a foreign occupant past retention is repaired, never left", async () => {
        const now = new Date("2026-08-01T00:00:00.000Z")
        const lastKey = keyAt(daysBefore(now, 60))

        const corpus = await makeCorpus("pair-wrong-object-past-retention")
        await addSession(corpus, "ses_f2", [lastKey])
        await seedState(corpus, { activity: seedContinuousActivityClock(lastKey, now) })
        assert.equal((await sweep(corpus, { now })).summary.archived, 1)
        const [archive] = await archiveNames(corpus)
        const generation = archive.slice(0, -".icmsnap".length)

        // Hold expiry off so the repair is observable at all: an unattributable
        // staging survivor suppresses it (rule B) without quarantining the
        // generation.
        const malformed = join(corpus.stagingRoot, "ses_f2")
        await mkdir(malformed, { recursive: true })
        await writeFile(join(malformed, `${lastKey}.json`), Buffer.from("unattributed survivor"))

        // A FOREIGN REGULAR FILE at the recovery name — a wrong-object
        // occupant, not an absent copy. This generation is 60 days old against
        // retainDays 45; no age-derived condition may leave a foreign object
        // standing at a name that must be a second name for this final.
        const recoveryPath = join(corpus.contextDirectory, `${generation}.verified`)
        const foreign = Buffer.from("a foreign generation's bytes under this generation's name")
        await rm(recoveryPath, { force: true })
        await writeFile(recoveryPath, foreign)

        await sweep(corpus, { now })
        assert.equal((await archiveNames(corpus)).length, 1, "expiry stayed held off")
        assert.deepEqual(
            await readFile(recoveryPath),
            await readFile(join(corpus.contextDirectory, archive)),
            "the wrong-object occupant is replaced by a second name for this final",
        )
        assert.notDeepEqual(
            await readFile(recoveryPath),
            foreign,
            "a foreign occupant is never left standing at the recovery name",
        )
    })

    it("§5.3 step 4 rule B: an unattributable staging survivor suppresses expiry", async () => {
        const now = new Date("2026-08-01T00:00:00.000Z")
        const lastKey = keyAt(daysBefore(now, 60))

        async function archived(label: string): Promise<Corpus> {
            const corpus = await makeCorpus(label)
            await addSession(corpus, "ses_ruleb", [lastKey])
            await seedState(corpus, { activity: seedContinuousActivityClock(lastKey, now) })
            await sweep(corpus, { now })
            assert.equal((await archiveNames(corpus)).length, 1, `${label}: archive exists`)
            return corpus
        }

        // Control: with staging clear this archive expires on the next sweep,
        // so the case below is a suppression rather than a fixture that could
        // never have expired.
        const control = await archived("ruleb-control")
        assert.equal((await sweep(control, { now })).summary.expired, 1)

        // A staging directory whose own NAME does not parse still holds a
        // member of that archive's manifest. It is row 8 — quarantined and
        // reported — but it was invisible to the survivor test, so rule B
        // ("no member of its manifest survives unreaped") was evaluated
        // against an incomplete survivor set and expiry proceeded anyway.
        const blocked = await archived("ruleb-malformed")
        const malformed = join(blocked.stagingRoot, "ses_ruleb")
        await mkdir(malformed, { recursive: true })
        await writeFile(join(malformed, `${lastKey}.json`), Buffer.from("unattributed survivor"))

        const run = await sweep(blocked, { now })
        assert.equal(run.summary.expired, 0, "an unattributable survivor must suppress expiry")
        assert.equal((await archiveNames(blocked)).length, 1)
        assert.deepEqual(
            await readdir(malformed),
            [`${lastKey}.json`],
            "and the survivor itself is never deleted",
        )
    })
})

describe("CP-044 step 8 — the economy-only lock protocol", () => {
    type Maintenance = typeof import("../lib/log-maintenance.js")
    type LockRecord = import("../lib/log-maintenance.js").LockOwnerRecord

    const MINUTE_MS = 60 * 1000
    let lockCounter = 0

    // Determinism comes from the protocol's state transitions, which are
    // deterministic. No racing processes, no timers, no sleeps, no subprocesses:
    // a flaky test on a data-loss guard is worse than none, because it trains
    // people to re-run it.
    async function lockRoot(label: string): Promise<{ maintenance: Maintenance; root: string }> {
        const maintenance = await import("../lib/log-maintenance.js")
        const root = join(TEST_ROOT, `lock-${++lockCounter}-${label}`)
        await mkdir(join(root, "context"), { recursive: true })
        return { maintenance, root }
    }

    function acquire(
        maintenance: Maintenance,
        root: string,
        now: Date,
        extra: Partial<Parameters<Maintenance["acquireSweepLock"]>[0]> = {},
    ) {
        return maintenance.acquireSweepLock({
            logRoot: root,
            sweepIntervalHours: 0,
            clock: () => now,
            scheduleHeartbeat: false,
            ...extra,
        })
    }

    async function plantLock(
        maintenance: Maintenance,
        root: string,
        record: Partial<LockRecord>,
    ): Promise<string> {
        const path = maintenance.sweepLockPath(root)
        await writeFile(
            path,
            JSON.stringify(
                {
                    pid: 4242,
                    host: "peer-host",
                    startedAt: "2026-08-01T00:00:00.000Z",
                    heartbeatAt: "2026-08-01T00:00:00.000Z",
                    phase: "archiving",
                    ...record,
                },
                null,
                2,
            ),
            "utf8",
        )
        return path
    }

    it("T-22: a second acquisition without an intervening release reports not-acquired", async () => {
        const { maintenance, root } = await lockRoot("exclusion")
        const now = new Date("2026-08-01T12:00:00.000Z")
        const first = await acquire(maintenance, root, now)
        assert.equal(first.status, "acquired")
        const second = await acquire(maintenance, root, now)
        assert.equal(second.status, "not-acquired")
        if (second.status !== "not-acquired") assert.fail("second acquisition must be refused")
        assert.equal(second.reason, "held-by-live-owner")
        if (first.status === "acquired") await first.lock.release()
    })

    it("T-23: a lock past the stale threshold is taken over with one line naming the prior owner", async () => {
        const { maintenance, root } = await lockRoot("stale-takeover")
        const now = new Date("2026-08-01T12:00:00.000Z")
        await plantLock(maintenance, root, {
            heartbeatAt: new Date(now.getTime() - 16 * MINUTE_MS).toISOString(),
        })
        const takeovers: { pid: number; host: string }[] = []
        const result = await acquire(maintenance, root, now, {
            onTakeover: (prior) => takeovers.push(prior),
        })
        assert.equal(result.status, "acquired")
        assert.equal(takeovers.length, 1, "exactly one takeover line")
        assert.deepEqual(takeovers[0], { pid: 4242, host: "peer-host" })
        if (result.status === "acquired") {
            assert.deepEqual(result.lock.tookOverFrom, { pid: 4242, host: "peer-host" })
            await result.lock.release()
        }
    })

    it("T-24: a fresh heartbeat is never stolen and the lock file is byte-unchanged", async () => {
        const { maintenance, root } = await lockRoot("fresh-lock")
        const now = new Date("2026-08-01T12:00:00.000Z")
        const path = await plantLock(maintenance, root, { heartbeatAt: now.toISOString() })
        const before = await readFile(path)
        const result = await acquire(maintenance, root, now)
        assert.equal(result.status, "not-acquired")
        if (result.status !== "not-acquired") assert.fail("a live lock must not be taken")
        assert.equal(result.reason, "held-by-live-owner")
        assert.deepEqual(await readFile(path), before)
    })

    it("T-25: the post-unlink retry is bounded to exactly one", async () => {
        const { maintenance, root } = await lockRoot("bounded-retry")
        const now = new Date("2026-08-01T12:00:00.000Z")
        await plantLock(maintenance, root, {
            heartbeatAt: new Date(now.getTime() - 20 * MINUTE_MS).toISOString(),
        })
        let recreated = 0
        const result = await acquire(maintenance, root, now, {
            hooks: {
                afterStaleUnlink: async () => {
                    // A competing takeover wins the race exactly once.
                    recreated += 1
                    await plantLock(maintenance, root, { pid: 9999, host: "competitor" })
                },
            },
        })
        assert.equal(recreated, 1, "the stale unlink is attempted once, not in a loop")
        assert.equal(result.status, "not-acquired")
        if (result.status !== "not-acquired") assert.fail("losing the race is a normal outcome")
        assert.equal(result.reason, "lost-takeover-race")
    })

    it("T-27: a failed release cannot deadlock the sweeper permanently", async () => {
        const { maintenance, root } = await lockRoot("failed-release")
        const now = new Date("2026-08-01T12:00:00.000Z")
        const failures: string[] = []
        const first = await acquire(maintenance, root, now, {
            onFailure: (message) => failures.push(message),
            hooks: {
                beforeReleaseUnlink: () => {
                    throw new Error("simulated unlink failure")
                },
            },
        })
        assert.equal(first.status, "acquired")
        if (first.status === "acquired") await first.lock.release()
        assert.equal(failures.length, 1, "recorded once and not retried")
        assert.match(failures[0], /release failed/)
        assert.ok(existsSync(maintenance.sweepLockPath(root)), "the lock survives a failed release")

        // Still held immediately afterwards...
        const blocked = await acquire(maintenance, root, now)
        assert.equal(blocked.status, "not-acquired")
        // ...and reclaimable once past the stale threshold: a delayed sweep,
        // never a permanent one.
        const later = new Date(now.getTime() + 16 * MINUTE_MS)
        const recovered = await acquire(maintenance, root, later)
        assert.equal(recovered.status, "acquired")
        if (recovered.status === "acquired") await recovered.lock.release()
    })

    it("T-28: the debounce decision is post-acquisition, not the cheap pre-check", async () => {
        const { maintenance, root } = await lockRoot("post-acquire-debounce")
        const now = new Date("2026-08-01T12:00:00.000Z")
        await maintenance.saveSweepState(root, {
            lastCompletedAt: new Date(now.getTime() - 48 * 60 * MINUTE_MS).toISOString(),
        })
        const result = await maintenance.acquireSweepLock({
            logRoot: root,
            sweepIntervalHours: 24,
            clock: () => now,
            scheduleHeartbeat: false,
            hooks: {
                afterAcquire: async () => {
                    // A peer completes a sweep between the pre-check and the
                    // post-acquisition re-read.
                    await maintenance.saveSweepState(root, {
                        lastCompletedAt: new Date(now.getTime() - MINUTE_MS).toISOString(),
                    })
                },
            },
        })
        assert.equal(result.status, "not-acquired")
        if (result.status !== "not-acquired") assert.fail("a fresh completion must debounce")
        assert.equal(result.reason, "debounced-postacquire")
        assert.equal(
            existsSync(maintenance.sweepLockPath(root)),
            false,
            "the lock is released when the post-acquisition check debounces",
        )
    })

    it("T-30: takeover is heartbeat-only — no process.kill and no hostname comparison", async () => {
        const { maintenance, root } = await lockRoot("heartbeat-only")
        const now = new Date("2026-08-01T12:00:00.000Z")
        // Every accelerator Revisions 4-10 accepted, present at once: this
        // machine's own host, and a pid that is absent locally.
        await plantLock(maintenance, root, {
            pid: 0x7ffffffe,
            host: (await import("node:os")).hostname(),
            heartbeatAt: now.toISOString(),
        })

        const killed: unknown[] = []
        const realKill = process.kill.bind(process)
        ;(process as any).kill = (...args: unknown[]) => {
            killed.push(args)
            return (realKill as any)(...args)
        }
        try {
            const result = await acquire(maintenance, root, now)
            assert.equal(result.status, "not-acquired", "a fresh heartbeat is authoritative")
        } finally {
            ;(process as any).kill = realKill
        }
        assert.deepEqual(killed, [], "acquisition performs no process.kill")

        // The mechanical form of the claim, over the whole subsystem rather than
        // only the executed path: the accelerator was removed, not merely unused.
        const moduleDir = fileURLToPath(new URL("../lib/log-maintenance/", import.meta.url))
        const sources = (await readdir(moduleDir)).filter((name) => name.endsWith(".ts"))
        assert.ok(sources.length >= 8, "the subsystem source scan found its modules")
        for (const name of sources) {
            const text = await readFile(join(moduleDir, name), "utf8")
            const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
            assert.equal(/process\.kill/.test(code), false, `${name} performs no process.kill`)
            if (name !== "lock.ts") {
                assert.equal(/hostname/.test(code), false, `${name} reads no hostname`)
            }
        }
        // `host` is a recorded diagnostic in the owner record and nothing else:
        // it is never compared and never hashed.
        const lockSource = (await readFile(join(moduleDir, "lock.ts"), "utf8"))
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/^\s*\/\/.*$/gm, "")
        assert.equal((lockSource.match(/hostname\(\)/g) ?? []).length, 1)
        assert.equal(/hostname\(\)\s*===|===\s*hostname\(\)/.test(lockSource), false)
        assert.equal(/createHash|digest/.test(lockSource), false, "no hostname hash anywhere")
    })

    it("the two 15-minute thresholds are separately bound, so tuning one cannot retime the other", async () => {
        // The claim is about the *consumers*, not the declarations: two
        // constants both exist even while a consumer reads the wrong one, so an
        // export-side check would pass against the very coupling this pins. The
        // equal values also mean no behavioural test can separate them — a
        // recoupling changes nothing observable until someone tunes the lock and
        // silently retimes reconciliation. That is what makes the source the
        // right surface here, as it is for the accelerator check above.
        const moduleDir = fileURLToPath(new URL("../lib/log-maintenance/", import.meta.url))
        const bodyOf = async (name: string): Promise<string> =>
            (await readFile(join(moduleDir, name), "utf8"))
                .replace(/\/\*[\s\S]*?\*\//g, "")
                .replace(/^\s*\/\/.*$/gm, "")

        const reconcileSource = await bodyOf("reconcile.ts")
        assert.ok(
            /STALE_STAGING_TEMP_MINUTES/.test(reconcileSource),
            "reconciliation times its abandoned temps on the staging-temp threshold",
        )
        assert.equal(
            /STALE_LOCK_MINUTES/.test(reconcileSource),
            false,
            "and never on the lock's stale-lease threshold",
        )

        const lockBody = await bodyOf("lock.ts")
        assert.ok(/STALE_LOCK_MINUTES/.test(lockBody), "the lock times its lease on its own")
        assert.equal(
            /STALE_STAGING_TEMP_MINUTES/.test(lockBody),
            false,
            "and never on reconciliation's quiescence heuristic",
        )

        // Neither may reach past its own constant to the other's value.
        const constantsSource = await bodyOf("constants.ts")
        for (const name of ["STALE_LOCK_MINUTES", "STALE_STAGING_TEMP_MINUTES"]) {
            assert.equal(
                (constantsSource.match(new RegExp(`export const ${name}\\b`, "g")) ?? []).length,
                1,
                `${name} is declared exactly once`,
            )
        }
    })

    it("T-29: staging temps are process-unique, so two writers can never interleave into one", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        const root = join(TEST_ROOT, `lock-${++lockCounter}-unique-temp`)
        const contextDirectory = join(root, "context")
        const sessionId = "ses_temp"
        await mkdir(join(contextDirectory, sessionId), { recursive: true })

        const snapshots = ["2026-07-01T00-00-00-000Z.json", "2026-07-01T01-00-00-000Z.json"]
        const corrupting = {
            createDecompressor: () =>
                new Transform({
                    transform(_chunk, _encoding, callback) {
                        callback(null, Buffer.from("corrupt"))
                    },
                }),
        }

        const tempPaths: string[] = []
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const stagingDirectory = await maintenance.createGenerationStagingDirectory(
                root,
                sessionId,
            )
            for (const name of snapshots) {
                await writeFile(join(stagingDirectory, name), Buffer.from(`body-${name}`))
            }
            const result = await maintenance.archiveDetachedGeneration({
                logRoot: root,
                contextDirectory,
                stagingDirectory,
                sessionId,
                logger: { info: () => {}, error: () => {} },
                verifier: corrupting,
            })
            assert.equal(result.status, "failed")
            if (result.status !== "failed") assert.fail("the corrupting verifier must reject")
            assert.ok(result.tempPath !== undefined)
            tempPaths.push(result.tempPath!)
        }

        assert.notEqual(tempPaths[0], tempPaths[1], "two invocations never share a temp path")
        for (const path of tempPaths) {
            const base = path.slice(path.lastIndexOf("\\") + 1).split("/").pop()!
            assert.ok(
                maintenance.parseStagingTempName(base) !== null,
                `${base} matches <gen>.<pid>.<rand>.tmp`,
            )
            assert.ok(base.includes(`.${process.pid}.`), "the temp name carries this pid")
            assert.equal(existsSync(path), false, "each attempt removes only its own temp")
        }
    })
})

describe("CP-044 step 8 — T-9 class-directed path confinement", () => {
    type Maintenance = typeof import("../lib/log-maintenance.js")

    let gateCounter = 0

    interface Published {
        maintenance: Maintenance
        root: string
        contextDirectory: string
        stagingRoot: string
        stagingDirectory: string
        sessionId: string
        generation: string
        finalPath: string
        recoveryPath: string
        snapshots: string[]
        promotion: import("../lib/log-maintenance.js").PromotionProvenance
    }

    /** A genuinely published generation: final + hardlinked recovery + surviving originals. */
    async function publishFixture(label: string, sessionId = "ses_gate"): Promise<Published> {
        const maintenance = await import("../lib/log-maintenance.js")
        const root = join(TEST_ROOT, `gate-${++gateCounter}-${label}`)
        const contextDirectory = join(root, "context")
        const sessionDirectory = join(contextDirectory, sessionId)
        await mkdir(sessionDirectory, { recursive: true })
        const snapshots = ["2026-06-01T00-00-00-000Z.json", "2026-06-01T01-00-00-000Z.json"]
        for (const name of snapshots) {
            await writeFile(join(sessionDirectory, name), Buffer.from(`payload ${name}`))
        }
        const scan = await maintenance.scanSnapshotSession({
            logRoot: root,
            sessionId,
            plainDays: 1,
            sessionCapGiB: 0,
            now: new Date("2026-08-01T00:00:00.000Z"),
        })
        const selection = maintenance.selectSnapshotGeneration(scan)
        assert.ok(selection !== null)
        const stagingDirectory = await maintenance.createGenerationStagingDirectory(root, sessionId)
        const detached = await maintenance.detachFrozenSelection(selection, stagingDirectory)
        assert.equal(detached.status, "detached")
        const result = await maintenance.archiveDetachedGeneration({
            logRoot: root,
            contextDirectory,
            stagingDirectory,
            sessionId,
            logger: { info: () => {}, error: () => {} },
        })
        if (result.status === "failed") assert.fail(result.error)
        assert.equal(result.status, "published")
        return {
            maintenance,
            root,
            contextDirectory,
            stagingRoot: join(root, "staging"),
            stagingDirectory,
            sessionId,
            generation: result.archiveName.slice(0, -".icmsnap".length),
            finalPath: result.finalPath,
            recoveryPath: result.recoveryPath,
            snapshots,
            promotion: result.promotion,
        }
    }

    /**
     * A grant is derived from an archive, so the helper reads the object it
     * names. `archivePath` may be absent in the negative cases — a grant for a
     * generation with no archive at all — where a placeholder identity is
     * correct: the grant is refused before any identity is consulted.
     */
    async function expiryGrant(generation: string, archivePath?: string, retainDays = 45) {
        const maintenance = await import("../lib/log-maintenance.js")
        const identity =
            archivePath === undefined ? null : await maintenance.readIdentity(archivePath)
        return {
            kind: "expiry" as const,
            generation,
            activityAge: retainDays + 1,
            wallAge: retainDays + 1,
            retainDays,
            archiveIdentity: identity ?? { dev: 1n, ino: 1n, birthNs: 1n },
        }
    }

    it("T-9 positive: every legitimate destructive class actually succeeds under confinement", async () => {
        const fixture = await publishFixture("positive")
        const { maintenance, root, contextDirectory, stagingRoot, stagingDirectory } = fixture

        // 1. A detached original, under C-30's snapshot grammar.
        const original = await maintenance.performGuardedRemoval({
            class: "detached-original",
            logRoot: root,
            stagingDirectory,
            name: fixture.snapshots[0],
        })
        assert.equal(original.status, "removed")

        // 2. A stale unverified staging temp.
        const tempName = `${fixture.generation}.${process.pid}.${randomUUID()}.tmp`
        await writeFile(join(stagingDirectory, tempName), Buffer.from("partial"))
        const temp = await maintenance.performGuardedRemoval({
            class: "staging-temp",
            logRoot: root,
            stagingDirectory,
            name: tempName,
        })
        assert.equal(temp.status, "removed")

        // 3. A wrong-object occupant, under postcondition 1's repair. Plant a
        //    different object at the recovery pathname first.
        await unlink(fixture.recoveryPath)
        await writeFile(fixture.recoveryPath, Buffer.from("a foreign generation's bytes"))
        const foreignIdentity = await maintenance.readIdentity(fixture.recoveryPath)
        assert.ok(foreignIdentity !== null)
        const repair = await maintenance.performGuardedRemoval({
            class: "wrong-object-occupant",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            finalPath: fixture.finalPath,
            occupantIdentity: foreignIdentity,
        })
        assert.equal(repair.status, "removed", "the gate admits postcondition 1's repair")
        await link(fixture.finalPath, fixture.recoveryPath)

        // 4 and 5. One grant, two names — as a real sweep derives it. The pair
        //          invariant makes the archive's identity the expectation at
        //          both, `<gen>.verified` first.
        const grant = await expiryGrant(fixture.generation, fixture.finalPath)
        const expiredCopy = await maintenance.performGuardedRemoval({
            class: "expiry-recovery-name",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            authorization: grant,
        })
        assert.equal(expiredCopy.status, "removed")

        const expiredArchive = await maintenance.performGuardedRemoval({
            class: "archive",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            authorization: grant,
        })
        assert.equal(expiredArchive.status, "removed")

        // 6. An empty staging directory.
        await unlink(join(stagingDirectory, fixture.snapshots[1]))
        const stagingName = stagingDirectory.slice(stagingRoot.length + 1)
        const directory = await maintenance.performGuardedRemoval({
            class: "staging-directory",
            logRoot: root,
            stagingRoot,
            name: stagingName,
        })
        assert.equal(directory.status, "removed")
    })

    it("T-9 negative: wrong class, wrong root, and unclassifiable names are refused, never deleted", async () => {
        const fixture = await publishFixture("negative")
        const { maintenance, root, contextDirectory, stagingRoot, stagingDirectory } = fixture

        const tempName = `${fixture.generation}.${process.pid}.${randomUUID()}.tmp`
        await writeFile(join(stagingDirectory, tempName), Buffer.from("partial"))

        // A `.tmp` name offered to the detached-original unlink.
        const crossed = await maintenance.performGuardedRemoval({
            class: "detached-original",
            logRoot: root,
            stagingDirectory,
            name: tempName,
        })
        assert.equal(crossed.status, "refused")
        assert.ok(existsSync(join(stagingDirectory, tempName)), "the temp survives the refusal")

        // A snapshot name offered to the archive unlink.
        const snapshotAsArchive = await maintenance.performGuardedRemoval({
            class: "archive",
            logRoot: root,
            contextDirectory,
            generation: "2026-06-01T00-00-00-000Z",
            authorization: await expiryGrant("2026-06-01T00-00-00-000Z"),
        })
        assert.equal(snapshotAsArchive.status, "refused")

        // A name matching no artifact class at all.
        await writeFile(join(stagingDirectory, "notes.txt"), Buffer.from("x"))
        const unclassified = await maintenance.performGuardedRemoval({
            class: "detached-original",
            logRoot: root,
            stagingDirectory,
            name: "notes.txt",
        })
        assert.equal(unclassified.status, "refused")
        assert.ok(existsSync(join(stagingDirectory, "notes.txt")))

        // Separators and traversal in a segment.
        for (const hostile of ["..", "../escape.json", "sub\\escape.json", "sub/escape.json"]) {
            const refused = await maintenance.performGuardedRemoval({
                class: "detached-original",
                logRoot: root,
                stagingDirectory,
                name: hostile,
            })
            assert.equal(refused.status, "refused", `${hostile} is refused`)
        }

        // The wrong root: a context directory that is not the C-22 root.
        const foreignRoot = join(TEST_ROOT, `gate-${++gateCounter}-foreign`)
        await mkdir(join(foreignRoot, "context"), { recursive: true })
        const wrongRoot = await maintenance.performGuardedRemoval({
            class: "expiry-recovery-name",
            logRoot: foreignRoot,
            contextDirectory,
            generation: fixture.generation,
            authorization: await expiryGrant(fixture.generation, fixture.finalPath),
        })
        assert.equal(wrongRoot.status, "refused")
        assert.ok(existsSync(fixture.recoveryPath), "nothing outside the resolved root is touched")

        // A staging directory that is not empty is refused.
        const stagingName = stagingDirectory.slice(stagingRoot.length + 1)
        const notEmpty = await maintenance.performGuardedRemoval({
            class: "staging-directory",
            logRoot: root,
            stagingRoot,
            name: stagingName,
        })
        assert.equal(notEmpty.status, "refused")
        assert.match(notEmpty.status === "refused" ? notEmpty.reason : "", /not empty/)

        // A symlinked component in the sweep input is refused via lstat.
        try {
            const linkPath = join(stagingDirectory, "2026-06-01T02-00-00-000Z.json")
            await symlink(fixture.finalPath, linkPath)
            const linked = await maintenance.performGuardedRemoval({
                class: "detached-original",
                logRoot: root,
                stagingDirectory,
                name: "2026-06-01T02-00-00-000Z.json",
            })
            assert.equal(linked.status, "refused", "a symlink in the input is refused")
            assert.ok(existsSync(fixture.finalPath), "the link target is untouched")
        } catch (error) {
            // Windows symlink creation needs privilege; the lexical and lstat
            // guards above already carry the confinement assertion.
            assert.ok((error as NodeJS.ErrnoException).code === "EPERM")
        }
    })

    it("T-9 guards: the three recovery-name classes share one grammar, so the guards decide", async () => {
        const fixture = await publishFixture("guards")
        const { maintenance, root, contextDirectory, stagingDirectory } = fixture

        // (i) EXPIRY offered for a generation not yet past retainDays.
        const premature = await maintenance.performGuardedRemoval({
            class: "expiry-recovery-name",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            authorization: {
                ...(await expiryGrant(fixture.generation, fixture.finalPath)),
                activityAge: 44,
                wallAge: 90,
            },
        })
        assert.equal(premature.status, "refused", "an unmet conjunct refuses the expiry unlink")
        assert.ok(existsSync(fixture.recoveryPath))

        // (ii) Postcondition 1 offered where the occupant IS the final. This is
        //      the decisive refusal: a published-generation recovery name is
        //      never unlinked outside expiry, and the two forbidden classes
        //      present the identical pathname as the one permitted repair.
        //      The grant is truthful here — it names the object actually at the
        //      pathname — so the refusal comes from the class guard, not the
        //      identity binding.
        const pairedIdentity = await maintenance.readIdentity(fixture.recoveryPath)
        assert.ok(pairedIdentity !== null)
        const paired = await maintenance.performGuardedRemoval({
            class: "wrong-object-occupant",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            finalPath: fixture.finalPath,
            occupantIdentity: pairedIdentity,
        })
        assert.equal(paired.status, "refused")
        assert.match(paired.status === "refused" ? paired.reason : "", /same object|only by expiry/)
        assert.ok(existsSync(fixture.recoveryPath), "a correctly paired copy is never touched")

        // (iii) Attempt-owned offered for a name this attempt did NOT promote.
        const notOwned = await maintenance.performGuardedRemoval({
            class: "attempt-owned-prepublication",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            provenance: { kind: "preexisting" },
            detachedOriginalsSurvive: true,
        })
        assert.equal(notOwned.status, "refused")
        assert.match(notOwned.status === "refused" ? notOwned.reason : "", /not attempt-owned/)
        assert.ok(existsSync(fixture.recoveryPath))

        // (iv) Attempt-owned whose detached originals no longer survive.
        const identity = await maintenance.readIdentity(fixture.recoveryPath)
        assert.ok(identity !== null)
        const originalsGone = await maintenance.performGuardedRemoval({
            class: "attempt-owned-prepublication",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            provenance: { kind: "createdByThisAttempt", ...identity! },
            detachedOriginalsSurvive: false,
        })
        assert.equal(originalsGone.status, "refused")
        assert.match(
            originalsGone.status === "refused" ? originalsGone.reason : "",
            /originals do not survive/,
        )
        assert.ok(existsSync(fixture.recoveryPath))

        // (a) Peer re-creation between (e) and 3f cleanup: a Boolean "I made it"
        //     would delete another owner's name here; captured identity refuses.
        await unlink(fixture.recoveryPath)
        await writeFile(fixture.recoveryPath, Buffer.from("peer re-created this pathname"))
        const peerRecreated = await maintenance.performGuardedRemoval({
            class: "attempt-owned-prepublication",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            provenance: { kind: "createdByThisAttempt", ...identity! },
            detachedOriginalsSurvive: true,
        })
        assert.equal(peerRecreated.status, "refused")
        assert.match(
            peerRecreated.status === "refused" ? peerRecreated.reason : "",
            /identity no longer matches/,
        )
        assert.ok(existsSync(fixture.recoveryPath), "the peer's object survives")

        // (b) Already gone: ENOENT is reclassify-and-report, never an error and
        //     never a licence to act.
        await unlink(fixture.recoveryPath)
        const alreadyGone = await maintenance.performGuardedRemoval({
            class: "attempt-owned-prepublication",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            provenance: { kind: "createdByThisAttempt", ...identity! },
            detachedOriginalsSurvive: true,
        })
        assert.equal(alreadyGone.status, "refused")
        assert.match(alreadyGone.status === "refused" ? alreadyGone.reason : "", /absent|unavailable/)

        // (c) Post-crash: a recovering sweep has no provenance and cannot derive
        //     one, so the attempt-owned unlink is simply not available to it.
        await link(fixture.finalPath, fixture.recoveryPath)
        const postCrash = await maintenance.performGuardedRemoval({
            class: "attempt-owned-prepublication",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            provenance: { kind: "failed" },
            detachedOriginalsSurvive: true,
        })
        assert.equal(postCrash.status, "refused")
        assert.ok(existsSync(fixture.recoveryPath))

        // No promotion provenance or age eligibility is inferred from a time.
        // Birth is only an incarnation discriminator in the shared constructor.
        const moduleDir = fileURLToPath(new URL("../lib/log-maintenance/", import.meta.url))
        const removalSource = (await readFile(join(moduleDir, "removal.ts"), "utf8"))
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/^\s*\/\/.*$/gm, "")
        for (const inferred of ["mtime", "atime", "birthtime", "manifest"]) {
            assert.equal(
                new RegExp(inferred).test(removalSource),
                false,
                `the gate never consults ${inferred}`,
            )
        }
        assert.ok(/bigint:\s*true/.test(removalSource), "identity is read as BigInt")
        const identitySource = (await readFile(join(moduleDir, "object-identity.ts"), "utf8"))
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/^\s*\/\/.*$/gm, "")
        assert.match(identitySource, /birthtimeNs/, "the constructor captures creation time")
        assert.doesNotMatch(
            identitySource.replace(/export function identityFromStats[\s\S]*?^}/m, ""),
            /\bbirthtimeNs\b/,
            "creation-time access is confined to identityFromStats",
        )

        // Originals are untouched throughout every refusal above.
        for (const name of fixture.snapshots) {
            assert.ok(existsSync(join(stagingDirectory, name)), `${name} survives`)
        }
    })

    it("T-9 ABA: an expiry grant authorizes its archive, never the name it occupied", async (t) => {
        const fixture = await publishFixture("aba")
        const { maintenance, root, contextDirectory } = fixture

        // A grant derived from THIS incarnation of the generation.
        const grant = await expiryGrant(fixture.generation, fixture.finalPath)
        // Keep the old inode allocated: this integration fixture must not rely
        // on the allocator choosing a different inode (T-A2).
        const held = join(root, "aba-held")
        await link(fixture.finalPath, held)
        t.after(() => unlink(held))

        // The ABA. The sweeper holding that grant is suspended; the generation
        // is expired; a later incarnation is published under the identical
        // `<sessionId>.<firstKey>__<lastKey>` name — the bounds are derived from
        // the snapshot keys, so a name really can be reoccupied. Every reusable
        // term of the grant still holds: same generation, same ages, same
        // retainDays. Only the object is different.
        await unlink(fixture.recoveryPath)
        await unlink(fixture.finalPath)
        await writeFile(fixture.finalPath, Buffer.from("a later incarnation of this generation"))
        await link(fixture.finalPath, fixture.recoveryPath)
        const successor = await maintenance.readIdentity(fixture.finalPath)
        assert.ok(successor !== null)
        assert.equal(
            maintenance.sameIncarnation(grant.archiveIdentity, successor),
            false,
            "the fixture really did reoccupy the name with a different object",
        )

        const staleCopy = await maintenance.performGuardedRemoval({
            class: "expiry-recovery-name",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            authorization: grant,
        })
        assert.equal(staleCopy.status, "refused", "the recovery name of a successor is not this grant's")
        const staleArchive = await maintenance.performGuardedRemoval({
            class: "archive",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            authorization: grant,
        })
        assert.equal(staleArchive.status, "refused", "and neither is the successor archive")

        assert.deepEqual(
            await readFile(fixture.finalPath),
            Buffer.from("a later incarnation of this generation"),
            "the successor survives an authorization that never named it",
        )
        assert.ok(existsSync(fixture.recoveryPath), "with its pair intact")

        // A truthful grant for the successor expires it — the binding refuses
        // staleness, not expiry. `<gen>.verified` first, then the archive.
        const truthful = await expiryGrant(fixture.generation, fixture.finalPath)
        assert.equal(
            (
                await maintenance.performGuardedRemoval({
                    class: "expiry-recovery-name",
                    logRoot: root,
                    contextDirectory,
                    generation: fixture.generation,
                    authorization: truthful,
                })
            ).status,
            "removed",
        )
        assert.equal(
            (
                await maintenance.performGuardedRemoval({
                    class: "archive",
                    logRoot: root,
                    contextDirectory,
                    generation: fixture.generation,
                    authorization: truthful,
                })
            ).status,
            "removed",
        )
        assert.equal(existsSync(fixture.finalPath), false, "expiry itself is not impeded")
    })

    it("T-9 ABA: an interrupted prior expiry does not strand the archive", async () => {
        // The failure direction the identity binding could have introduced. A
        // prior expiry that removed `<gen>.verified` and stopped leaves the
        // recovery name absent; absence must stay `absent` and never become a
        // refusal, or the archive is retained forever by its own missing copy.
        const fixture = await publishFixture("aba-absent")
        const { maintenance, root, contextDirectory } = fixture
        const grant = await expiryGrant(fixture.generation, fixture.finalPath)

        await unlink(fixture.recoveryPath)
        const absentCopy = await maintenance.performGuardedRemoval({
            class: "expiry-recovery-name",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            authorization: grant,
        })
        assert.equal(absentCopy.status, "absent", "a copy already gone is reclassification")
        const archive = await maintenance.performGuardedRemoval({
            class: "archive",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            authorization: grant,
        })
        assert.equal(archive.status, "removed", "and expiry completes")
    })

    it("T-9 barrier: an object swapped in after authorization is not the authorized object", async (t) => {
        const fixture = await publishFixture("barrier")
        const { maintenance, root, contextDirectory } = fixture

        // The caller inspects a foreign occupant and decides on the repair.
        // That inspection is the authorization, and it names THIS object.
        await unlink(fixture.recoveryPath)
        await writeFile(fixture.recoveryPath, Buffer.from("the occupant that was inspected"))
        const authorized = await maintenance.readIdentity(fixture.recoveryPath)
        assert.ok(authorized !== null)
        const held = join(root, "barrier-held")
        await link(fixture.recoveryPath, held)
        t.after(() => unlink(held))

        // THE SWAP — between the authorization and the unlink, the pathname
        // comes to hold a different object. Nothing about the *name* changed,
        // which is exactly why a name-derived grant cannot see this.
        await unlink(fixture.recoveryPath)
        await writeFile(fixture.recoveryPath, Buffer.from("a different object entirely"))
        const arrived = await maintenance.readIdentity(fixture.recoveryPath)
        assert.ok(arrived !== null)
        assert.equal(
            maintenance.sameIncarnation(authorized, arrived),
            false,
            "the fixture really did swap the object",
        )

        const stale = await maintenance.performGuardedRemoval({
            class: "wrong-object-occupant",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            finalPath: fixture.finalPath,
            occupantIdentity: authorized,
        })
        assert.equal(stale.status, "refused", "a grant naming a departed object licenses nothing")
        assert.match(stale.status === "refused" ? stale.reason : "", /changed since/)
        assert.deepEqual(
            await readFile(fixture.recoveryPath),
            Buffer.from("a different object entirely"),
            "the object that arrived is untouched",
        )

        // And the same grant, offered truthfully against the object that is
        // actually there, is admitted — the binding refuses staleness, not the
        // repair itself.
        const truthful = await maintenance.performGuardedRemoval({
            class: "wrong-object-occupant",
            logRoot: root,
            contextDirectory,
            generation: fixture.generation,
            finalPath: fixture.finalPath,
            occupantIdentity: arrived,
        })
        assert.equal(truthful.status, "removed", "the repair itself is not impeded")
    })
})

describe("CP-044 step 8 — T-63 the staging disposition partition", () => {
    type Maintenance = typeof import("../lib/log-maintenance.js")
    type Row = import("../lib/log-maintenance.js").DispositionRow

    const DAY_MS = 24 * 60 * 60 * 1000
    const NOW = new Date("2026-08-01T00:00:00.000Z")
    let tupleCounter = 0

    interface Tuple {
        maintenance: Maintenance
        root: string
        contextDirectory: string
        stagingRoot: string
        stagingDirectory: string
        sessionId: string
        generation: string
        finalPath: string
        recoveryPath: string
        originals: string[]
        tempPath: string | null
    }

    interface TupleSpec {
        final?: boolean
        /** true keeps the paired copy, "foreign" plants a different object. */
        copy?: boolean | "foreign"
        /** true keeps all, a number keeps that many (a partial REAP). */
        originals?: boolean | number
        temp?: boolean
        /** Omit the staging directory entirely — the R5-B1 window. */
        dropStaging?: boolean
    }

    async function buildTuple(label: string, spec: TupleSpec): Promise<Tuple> {
        const maintenance = await import("../lib/log-maintenance.js")
        const sessionId = "ses_tuple"
        const root = join(TEST_ROOT, `tuple-${++tupleCounter}-${label}`)
        const contextDirectory = join(root, "context")
        const sessionDirectory = join(contextDirectory, sessionId)
        await mkdir(sessionDirectory, { recursive: true })
        const originals = [
            "2026-06-01T00-00-00-000Z.json",
            "2026-06-01T01-00-00-000Z.json",
            "2026-06-01T02-00-00-000Z.json",
        ]
        for (const name of originals) {
            await writeFile(join(sessionDirectory, name), Buffer.from(`payload for ${name}`))
        }

        const scan = await maintenance.scanSnapshotSession({
            logRoot: root,
            sessionId,
            plainDays: 1,
            sessionCapGiB: 0,
            now: NOW,
        })
        const selection = maintenance.selectSnapshotGeneration(scan)
        assert.ok(selection !== null)
        const stagingDirectory = await maintenance.createGenerationStagingDirectory(root, sessionId)
        assert.equal((await maintenance.detachFrozenSelection(selection, stagingDirectory)).status, "detached")
        const published = await maintenance.archiveDetachedGeneration({
            logRoot: root,
            contextDirectory,
            stagingDirectory,
            sessionId,
            logger: { info: () => {}, error: () => {} },
        })
        if (published.status === "failed") assert.fail(published.error)
        assert.equal(published.status, "published")

        const generation = published.archiveName.slice(0, -".icmsnap".length)
        if (spec.final === false) await unlink(published.finalPath)
        if (spec.copy === false) await unlink(published.recoveryPath)
        if (spec.copy === "foreign") {
            await unlink(published.recoveryPath)
            await writeFile(published.recoveryPath, Buffer.from("another generation's bytes"))
        }

        let kept = originals
        if (spec.originals === false) kept = []
        else if (typeof spec.originals === "number") kept = originals.slice(0, spec.originals)
        for (const name of originals) {
            if (!kept.includes(name)) await unlink(join(stagingDirectory, name))
        }

        let tempPath: string | null = null
        if (spec.temp === true) {
            tempPath = join(stagingDirectory, `${generation}.${process.pid}.${randomUUID()}.tmp`)
            await writeFile(tempPath, Buffer.from("an unverified staged container"))
            // Age it past the stale threshold relative to the injected clock.
            const aged = new Date(NOW.getTime() - 60 * 60 * 1000)
            await utimes(tempPath, aged, aged)
        }
        if (spec.dropStaging === true) await rm(stagingDirectory, { recursive: true, force: true })

        return {
            maintenance,
            root,
            contextDirectory,
            stagingRoot: join(root, "staging"),
            stagingDirectory,
            sessionId,
            generation,
            finalPath: published.finalPath,
            recoveryPath: published.recoveryPath,
            originals: kept,
            tempPath,
        }
    }

    async function rowOf(tuple: Tuple): Promise<Row> {
        const gathered = await tuple.maintenance.gatherGenerations(
            tuple.root,
            tuple.contextDirectory,
            tuple.stagingRoot,
        )
        const matches = gathered.generations.filter(
            (candidate) => candidate.generation === tuple.generation,
        )
        assert.equal(matches.length, 1, "exactly one generation record is assembled")
        return tuple.maintenance.classifyGeneration(matches[0])
    }

    async function sweepTuple(tuple: Tuple, now = NOW, retainDays = 45) {
        const channel: string[] = []
        const summary = await tuple.maintenance.runMaintenanceSweep({
            logger: { info: () => {}, error: () => {} },
            logRoot: tuple.root,
            retention: { plainDays: 14, retainDays, sweepIntervalHours: 0, sessionCapGiB: 0 },
            clock: () => now,
            channel: (line) => channel.push(line),
            scheduleHeartbeat: false,
        })
        return { summary, channel }
    }

    async function stagingSurvivors(tuple: Tuple): Promise<string[]> {
        try {
            return (await readdir(tuple.stagingDirectory)).sort()
        } catch {
            return []
        }
    }

    it("T-63: every complete artifact tuple matches exactly one row and takes its disposition", async () => {
        // Row 6 — originals only: retry the archive from staging.
        const retry = await buildTuple("row6", { final: false, copy: false })
        assert.equal(await rowOf(retry), 6)
        await sweepTuple(retry)
        assert.equal((await archiveNamesIn(retry.contextDirectory)).length, 1, "row 6 archives")
        assert.deepEqual(await stagingSurvivors(retry), [], "and then reaps")

        // Row 4 — originals + a stale unverified temp: discard the temp ONLY.
        const staged = await buildTuple("row4", { final: false, copy: false, temp: true })
        assert.equal(await rowOf(staged), 4)
        await sweepTuple(staged)
        assert.equal(existsSync(staged.tempPath!), false, "the stale temp is discarded")
        assert.equal((await archiveNamesIn(staged.contextDirectory)).length, 1, "then it retries")

        // Row 3 — originals + copy, no final: publish FROM the copy.
        const verified = await buildTuple("row3", { final: false })
        assert.equal(await rowOf(verified), 3)
        await sweepTuple(verified)
        assert.ok(existsSync(verified.finalPath), "row 3 republishes the final")
        assert.deepEqual(await stagingSurvivors(verified), [], "then re-enters row 1 and reaps")

        // Row 3 — originals + temp + copy: the copy outranks the temp.
        const outranked = await buildTuple("row3-temp", { final: false, temp: true })
        assert.equal(await rowOf(outranked), 3)
        await sweepTuple(outranked)
        assert.ok(existsSync(outranked.finalPath))
        assert.equal(existsSync(outranked.tempPath!), false, "the temp is same-inode debris")

        // Row 1 — PUBLISHED: verify in full, reap, and RETAIN the copy.
        const published = await buildTuple("row1", {})
        assert.equal(await rowOf(published), 1)
        await sweepTuple(published)
        assert.deepEqual(await stagingSurvivors(published), [], "the originals are reaped")
        assert.ok(existsSync(published.recoveryPath), "<gen>.verified still exists after the sweep")

        // Row 1 — partial REAP: the survivors are a manifest subset.
        const partial = await buildTuple("row1-partial", { originals: 1 })
        assert.equal(await rowOf(partial), 1)
        await sweepTuple(partial)
        assert.deepEqual(await stagingSurvivors(partial), [])
        assert.ok(existsSync(partial.recoveryPath))

        // Row 2 — ARCHIVED: unlink nothing, run no confirmation.
        const archived = await buildTuple("row2", { originals: false })
        assert.equal(await rowOf(archived), 2)
        const beforeArchived = await readdir(archived.contextDirectory)
        await sweepTuple(archived)
        assert.deepEqual(
            (await readdir(archived.contextDirectory)).sort(),
            beforeArchived.sort(),
            "row 2 unlinks nothing and leaves <gen>.verified in place",
        )

        // Row 3 — the R5-B1 window: copy only, no final, NO staging entry at all.
        // This fixture fails outright against a staging-only enumeration.
        const window = await buildTuple("row3-r5b1", {
            final: false,
            originals: false,
            dropStaging: true,
        })
        assert.equal(await rowOf(window), 3)
        await sweepTuple(window)
        assert.ok(existsSync(window.finalPath), "the final is republished from the recovery name")
        assert.ok(existsSync(window.recoveryPath), "and the pair invariant holds afterwards")

        // Row 1 — copy ABSENT: postcondition 1 restores it by link before the reap.
        const restore = await buildTuple("row1-restore", { copy: false })
        assert.equal(await rowOf(restore), 1)
        await sweepTuple(restore)
        assert.ok(existsSync(restore.recoveryPath), "postcondition 1 restored the copy")
        const restoredFinal = await lstat(restore.finalPath, { bigint: true })
        const restoredCopy = await lstat(restore.recoveryPath, { bigint: true })
        assert.equal(restoredCopy.dev, restoredFinal.dev)
        assert.equal(restoredCopy.ino, restoredFinal.ino, "the copy is the same inode as its final")
        assert.deepEqual(await stagingSurvivors(restore), [], "and it existed across the reap")

        // Row 1 — a copy that is a DIFFERENT object: postcondition 1 replaces it.
        const foreign = await buildTuple("row1-foreign", { copy: "foreign" })
        assert.equal(await rowOf(foreign), 1)
        const foreignBefore = await lstat(foreign.recoveryPath, { bigint: true })
        await sweepTuple(foreign)
        const repairedFinal = await lstat(foreign.finalPath, { bigint: true })
        const repairedCopy = await lstat(foreign.recoveryPath, { bigint: true })
        assert.notEqual(repairedCopy.ino, foreignBefore.ino, "the foreign occupant was replaced")
        assert.equal(repairedCopy.dev, repairedFinal.dev)
        assert.equal(repairedCopy.ino, repairedFinal.ino, "exact bigint {dev,ino} match afterwards")
        assert.ok(
            typeof repairedCopy.ino === "bigint",
            "identity is carried as BigInt: the target volume yields inodes above MAX_SAFE_INTEGER",
        )

        // Row 1 — dominated debris: originals + temp + copy + final.
        const debris = await buildTuple("row1-debris", { temp: true })
        assert.equal(await rowOf(debris), 1)
        await sweepTuple(debris)
        assert.equal(existsSync(debris.tempPath!), false, "the dominated temp is cleared")
        assert.ok(existsSync(debris.recoveryPath), "and the copy is retained")
        // Re-run: it must classify as row 2, NOT row 5.
        assert.equal(await rowOf(debris), 2)
        await sweepTuple(debris)
        assert.ok(existsSync(debris.finalPath))

        // Row 5 — a temp with no originals: unmodelled, so quarantine.
        const unmodelled = await buildTuple("row5", {
            final: false,
            copy: false,
            originals: false,
            temp: true,
        })
        assert.equal(await rowOf(unmodelled), 5)
        const unmodelledRun = await sweepTuple(unmodelled)
        assert.ok(unmodelledRun.summary.quarantined >= 1, "row 5 quarantines and reports")
        assert.ok(existsSync(unmodelled.tempPath!), "and never dispositions the temp")

        // Row 8 — a malformed staging entry.
        const malformed = await buildTuple("row8", { final: false, copy: false })
        await writeFile(join(malformed.stagingDirectory, "garbage.dat"), Buffer.from("?"))
        assert.equal(await rowOf(malformed), 8)
        const malformedRun = await sweepTuple(malformed)
        assert.ok(malformedRun.summary.quarantined >= 1)
        for (const name of malformed.originals) {
            assert.ok(existsSync(join(malformed.stagingDirectory, name)), "originals survive row 8")
        }

        // Row 7 — an empty staging directory is removed.
        const empty = await buildTuple("row7", { final: false, copy: false, originals: false })
        await sweepTuple(empty)
        assert.equal(existsSync(empty.stagingDirectory), false, "the empty residue is removed")
    })

    it("T-63: mid-EXPIRY pairs first and expiry then removes both names", async () => {
        // final + NO copy + NO originals, already past retainDays. Postcondition
        // 1 restores the pair unconditionally; on this path step 4 unlinks both
        // names moments later, so the restore costs one `link()` and the end
        // state is exactly as before.
        const midExpiry = await buildTuple("mid-expiry", { copy: false, originals: false })
        assert.equal(await rowOf(midExpiry), 2)
        const lastKey = logPathsApi.parseArchiveName(`${midExpiry.generation}.icmsnap`)!.lastKey
        await writeFile(
            midExpiry.maintenance.sweepStatePath(midExpiry.root),
            JSON.stringify({ activity: continuousClock(lastKey, NOW) }, null, 2),
            "utf8",
        )
        const run = await sweepTuple(midExpiry)
        assert.equal(run.summary.expired, 1, "expiry removes the archive")
        assert.equal(existsSync(midExpiry.finalPath), false)
        assert.equal(existsSync(midExpiry.recoveryPath), false, "and the restored copy with it")
    })

    it("T-63: the residual denominator is invariant under representation change", async () => {
        const tuple = await buildTuple("denominator", {})
        const readDenominator = async (): Promise<number> => {
            await sweepTuple(tuple)
            const state = await tuple.maintenance.loadSweepState(tuple.root)
            return state.residual?.logicalCorpusBytes ?? -1
        }

        // PUBLISHED: originals in staging AND a complete archive of exactly those
        // originals. Summing them as disjoint double-counts precisely while
        // sweeping, which is when D-16's reversal condition needs stability.
        const beforeReap = await tuple.maintenance.runMaintenanceSweep({
            logger: { info: () => {}, error: () => {} },
            logRoot: tuple.root,
            retention: { plainDays: 14, retainDays: 45, sweepIntervalHours: 0, sessionCapGiB: 0 },
            clock: () => NOW,
            channel: () => {},
            scheduleHeartbeat: false,
        })
        const afterReap = beforeReap.residual.logicalCorpusBytes
        assert.ok(afterReap > 0)

        // Change only representations: restore and remove a hardlinked copy.
        await unlink(tuple.recoveryPath)
        assert.equal(await readDenominator(), afterReap, "removing a representation moves nothing")
        assert.ok(existsSync(tuple.recoveryPath), "postcondition 1 restored it")
        assert.equal(await readDenominator(), afterReap, "restoring one moves nothing either")
    })

    it("T-63: run accounting is hardlink-aware, and the naive total is exactly double", async () => {
        const tuple = await buildTuple("accounting", {})
        // Reach steady state first: the comparison below must differ ONLY by the
        // hardlink's presence, so both sweeps have to start from a reaped corpus.
        await sweepTuple(tuple)
        await sweepTuple(tuple)
        const counts = (await tuple.maintenance.loadSweepState(tuple.root)).lastResult!
        assert.equal(counts.scanned, 1, "scanned counts GENERATIONS, not directory entries")

        const entries = (await readdir(tuple.contextDirectory, { withFileTypes: true })).filter(
            (entry) => entry.isFile(),
        )
        assert.equal(entries.length, 2, "context/ holds the archive and its recovery name")
        const archiveSize = (await stat(tuple.finalPath)).size

        // The negative case, and the one that matters: a readdir + stat.size
        // total over context/ counts every archive twice, because the recovery
        // copy reports the archive's full size while occupying no storage. It
        // looks entirely plausible in a log line — internally consistent and
        // merely wrong.
        let naive = 0
        for (const entry of entries) {
            naive += (await stat(join(tuple.contextDirectory, entry.name))).size
        }
        assert.equal(naive, archiveSize * 2, "the naive total reports exactly double")
        assert.equal(counts.bytesAfter, archiveSize, "the hardlink-aware total counts it once")
        assert.notEqual(counts.bytesAfter, naive)

        // Removing and restoring the hardlink — expiry's own unlink and the pair
        // invariant's own restore — moves none of the four figures, since neither
        // allocates nor frees storage.
        await unlink(tuple.recoveryPath)
        await sweepTuple(tuple)
        assert.ok(existsSync(tuple.recoveryPath), "postcondition 1 restored the copy")
        const afterRestore = (await tuple.maintenance.loadSweepState(tuple.root)).lastResult!
        assert.equal(afterRestore.bytesAfter, counts.bytesAfter)
        assert.equal(afterRestore.bytesBefore, counts.bytesBefore)
        assert.equal(afterRestore.scanned, counts.scanned)
        assert.equal(afterRestore.archived, counts.archived)
    })

    it("T-63: backpressure engages at two consecutive unresolved sweeps, survives restart, releases", async () => {
        // A permanently unresolvable generation: a temp with no originals is
        // unmodelled, so it quarantines and stays unresolved.
        const stuck = await buildTuple("backpressure", {
            final: false,
            copy: false,
            originals: false,
            temp: true,
        })
        // A second, healthy session that WOULD be detached.
        const healthyDirectory = join(stuck.contextDirectory, "ses_healthy")
        await mkdir(healthyDirectory, { recursive: true })
        for (const key of ["2026-06-02T00-00-00-000Z", "2026-06-02T01-00-00-000Z"]) {
            await writeFile(join(healthyDirectory, `${key}.json`), Buffer.from(key))
        }

        const first = await sweepTuple(stuck)
        let state = await stuck.maintenance.loadSweepState(stuck.root)
        assert.equal(state.staging?.consecutiveUnresolvedSweeps, 1)
        assert.equal(first.summary.backpressureActive, false, "detachment still proceeds")
        assert.equal(first.summary.archived >= 1, true, "the healthy session archived")

        // A fresh sweeper reloads the streak from disk — an in-memory count would
        // reset and the threshold could never be reached.
        const second = await sweepTuple(stuck)
        state = await stuck.maintenance.loadSweepState(stuck.root)
        assert.equal(state.staging?.consecutiveUnresolvedSweeps, 2)
        assert.equal(second.summary.backpressureActive, true)
        assert.equal(state.staging?.backpressureActive, true)
        assert.ok(
            second.channel.some((line) => /BACKPRESSURE ACTIVE/.test(line)),
            "a sweeper that has stopped detaching says so",
        )

        // The hard floor: no age- or count-based rule ever deletes a detached
        // original, including under sustained backpressure.
        assert.ok(existsSync(stuck.tempPath!), "staging is never expired")

        // Make it resolvable and assert the count resets and detachment resumes.
        await rm(stuck.stagingDirectory, { recursive: true, force: true })
        const third = await sweepTuple(stuck)
        state = await stuck.maintenance.loadSweepState(stuck.root)
        assert.equal(state.staging?.consecutiveUnresolvedSweeps, 0)
        assert.equal(third.summary.backpressureActive, false)
    })

    // Local helpers kept beside their only consumers.
    async function archiveNamesIn(contextDirectory: string): Promise<string[]> {
        return (await readdir(contextDirectory))
            .filter((name) => logPathsApi.parseArchiveName(name) !== null)
            .sort()
    }

    function continuousClock(lastKey: string, now: Date) {
        const start = Date.parse(`${lastKey.slice(0, 10)}T00:00:00.000Z`)
        const end = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`)
        const log: { date: string; day: number }[] = []
        for (let stamp = start; stamp <= end; stamp += DAY_MS) {
            log.push({ date: new Date(stamp).toISOString().slice(0, 10), day: log.length + 1 })
        }
        return {
            activityDay: log.length,
            lastObservedDate: log[log.length - 1].date,
            floorDay: log[0].day,
            log,
        }
    }
})

describe("CP-044 step 8 — crash recovery, tiering, and retention", () => {
    type Maintenance = typeof import("../lib/log-maintenance.js")

    const DAY_MS = 24 * 60 * 60 * 1000
    const NOW = new Date("2026-08-01T00:00:00.000Z")
    let crashCounter = 0

    function continuousClock(lastKey: string, now: Date) {
        const start = Date.parse(`${lastKey.slice(0, 10)}T00:00:00.000Z`)
        const end = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`)
        const log: { date: string; day: number }[] = []
        for (let stamp = start; stamp <= end; stamp += DAY_MS) {
            log.push({ date: new Date(stamp).toISOString().slice(0, 10), day: log.length + 1 })
        }
        return {
            activityDay: log.length,
            lastObservedDate: log[log.length - 1].date,
            floorDay: log[0].day,
            log,
        }
    }

    interface Scene {
        maintenance: Maintenance
        root: string
        contextDirectory: string
        stagingRoot: string
        sessionId: string
    }

    async function scene(label: string, sessionId = "ses_crash"): Promise<Scene> {
        const maintenance = await import("../lib/log-maintenance.js")
        const root = join(TEST_ROOT, `crash-${++crashCounter}-${label}`)
        const contextDirectory = join(root, "context")
        await mkdir(join(contextDirectory, sessionId), { recursive: true })
        return { maintenance, root, contextDirectory, stagingRoot: join(root, "staging"), sessionId }
    }

    async function seedSnapshots(s: Scene, keys: readonly string[]): Promise<void> {
        for (const key of keys) {
            await writeFile(
                join(s.contextDirectory, s.sessionId, `${key}.json`),
                Buffer.from(`payload ${key}`),
            )
        }
    }

    /** Detach a dormant session into staging without archiving it. */
    async function detachOnly(s: Scene): Promise<string> {
        const scan = await s.maintenance.scanSnapshotSession({
            logRoot: s.root,
            sessionId: s.sessionId,
            plainDays: 1,
            sessionCapGiB: 0,
            now: NOW,
        })
        const selection = s.maintenance.selectSnapshotGeneration(scan)
        assert.ok(selection !== null)
        const stagingDirectory = await s.maintenance.createGenerationStagingDirectory(
            s.root,
            s.sessionId,
        )
        const detached = await s.maintenance.detachFrozenSelection(selection, stagingDirectory)
        assert.equal(detached.status, "detached")
        return stagingDirectory
    }

    async function publish(s: Scene, stagingDirectory: string, verifier?: any) {
        return await s.maintenance.archiveDetachedGeneration({
            logRoot: s.root,
            contextDirectory: s.contextDirectory,
            stagingDirectory,
            sessionId: s.sessionId,
            logger: { info: () => {}, error: () => {} },
            verifier,
        })
    }

    async function sweepScene(
        s: Scene,
        now = NOW,
        retention: Record<string, number> = {},
        verifier?: any,
    ) {
        const channel: string[] = []
        const summary = await s.maintenance.runMaintenanceSweep({
            logger: { info: () => {}, error: () => {} },
            logRoot: s.root,
            retention: {
                plainDays: 14,
                retainDays: 45,
                sweepIntervalHours: 0,
                sessionCapGiB: 0,
                ...retention,
            },
            clock: () => now,
            channel: (line) => channel.push(line),
            scheduleHeartbeat: false,
            verifier,
        })
        return { summary, channel }
    }

    async function archivesIn(s: Scene): Promise<string[]> {
        return (await readdir(s.contextDirectory))
            .filter((name) => logPathsApi.parseArchiveName(name) !== null)
            .sort()
    }

    const KEYS = [
        "2026-06-01T00-00-00-000Z",
        "2026-06-01T01-00-00-000Z",
        "2026-06-01T02-00-00-000Z",
    ]

    it("T-31: a crash after FREEZE re-hashes from staging and completes", async () => {
        const s = await scene("freeze")
        await seedSnapshots(s, KEYS)
        const staging = await detachOnly(s)
        // DETACH precedes FREEZE, so the objects are already in staging and the
        // live directory is already short the detached candidate list.
        assert.deepEqual((await readdir(join(s.contextDirectory, s.sessionId))).sort(), [])
        assert.equal((await readdir(staging)).length, KEYS.length)

        await sweepScene(s)
        assert.equal((await archivesIn(s)).length, 1, "the next sweep completes the archive")
        assert.equal(existsSync(staging), false, "and no object is missing from either location")
    })

    it("T-32: a crash after STAGE discards the orphan temp and re-archives; originals intact", async () => {
        const s = await scene("stage")
        await seedSnapshots(s, KEYS)
        const staging = await detachOnly(s)
        const orphan = join(
            staging,
            `${s.sessionId}.${KEYS[0]}__${KEYS[2]}.${process.pid}.${randomUUID()}.tmp`,
        )
        await writeFile(orphan, Buffer.from("half-written container"))
        const aged = new Date(NOW.getTime() - 60 * 60 * 1000)
        await utimes(orphan, aged, aged)

        await sweepScene(s)
        assert.equal(existsSync(orphan), false, "the orphan temp is discarded")
        assert.equal((await archivesIn(s)).length, 1, "and the generation re-archives")
    })

    it("T-33: a crash after VERIFY leaves a recovery copy that cleanup RETAINS, never discards", async () => {
        const s = await scene("verify")
        await seedSnapshots(s, KEYS)
        const staging = await detachOnly(s)
        const published = await publish(s, staging)
        if (published.status === "failed") assert.fail(published.error)
        assert.equal(published.status, "published")
        // The crash-after-VERIFY state: the temp was promoted to
        // context/<gen>.verified, and no archive is published.
        await unlink(published.finalPath)
        assert.ok(existsSync(published.recoveryPath))
        assert.deepEqual(await archivesIn(s), [], "no archive exists, so no logic can trust one")
        for (const key of KEYS) assert.ok(existsSync(join(staging, `${key}.json`)))

        // Assert the negative explicitly: an implementer reading "attempt-owned"
        // as "removable" would delete the only verified artifact here. A
        // crash-interrupted copy with no final is a recovery INPUT, not debris.
        const gathered = await s.maintenance.gatherGenerations(
            s.root,
            s.contextDirectory,
            s.stagingRoot,
        )
        const record = gathered.generations.find((g) => g.recoveryPath !== null)
        assert.ok(record !== undefined)
        assert.equal(s.maintenance.classifyGeneration(record!), 3, "VERIFIED is row 3, not debris")

        await sweepScene(s)
        assert.ok(existsSync(published.finalPath), "row 3 publishes FROM the copy")
        assert.ok(existsSync(published.recoveryPath), "and never discards it")
    })

    it("T-34: a crash after PUBLISH reconciles — reap on match, quarantine on mismatch", async () => {
        // Match branch.
        const ok = await scene("publish-match")
        await seedSnapshots(ok, KEYS)
        const okStaging = await detachOnly(ok)
        assert.equal((await publish(ok, okStaging)).status, "published")
        const okRun = await sweepScene(ok)
        assert.equal(okRun.summary.reaped, 1, "the archive re-verifies against the originals")
        assert.equal(existsSync(okStaging), false)

        // Mismatch branch: corrupt the published archive's payload.
        const bad = await scene("publish-mismatch")
        await seedSnapshots(bad, KEYS)
        const badStaging = await detachOnly(bad)
        const badPublished = await publish(bad, badStaging)
        if (badPublished.status === "failed") assert.fail(badPublished.error)
        assert.equal(badPublished.status, "published")
        const bytes = await readFile(badPublished.finalPath)
        bytes[bytes.length - 5] ^= 0xff
        await unlink(badPublished.finalPath)
        await unlink(badPublished.recoveryPath)
        await writeFile(badPublished.finalPath, bytes)

        const badRun = await sweepScene(bad)
        assert.equal(badRun.summary.reaped, 0, "a mismatch never licenses a reap")
        assert.ok(badRun.summary.quarantined >= 1, "it quarantines and reports")
        for (const key of KEYS) {
            assert.ok(existsSync(join(badStaging, `${key}.json`)), `${key} is retained`)
        }
    })

    it("T-35: a crash mid-REAP finishes from the manifest subset and touches nothing outside it", async () => {
        const s = await scene("mid-reap")
        await seedSnapshots(s, KEYS)
        const staging = await detachOnly(s)
        const published = await publish(s, staging)
        assert.equal(published.status, "published")
        // A subset of the manifest remains.
        await unlink(join(staging, `${KEYS[0]}.json`))
        // A file outside the manifest, written after the freeze. It is dated
        // inside `plainDays`, so the live directory stays non-dormant and the
        // ordinary archiving path never claims it — leaving the reap as the only
        // thing that could touch it.
        const bystander = join(s.contextDirectory, s.sessionId, "2026-07-31T00-00-00-000Z.json")
        await writeFile(bystander, Buffer.from("not a member of this generation"))

        await sweepScene(s)
        assert.equal(existsSync(staging), false, "the surviving subset is recognized and reaped")
        assert.ok(existsSync(bystander), "no file outside the manifest is touched")
        assert.deepEqual(
            (await readdir(join(s.contextDirectory, s.sessionId))).sort(),
            ["2026-07-31T00-00-00-000Z.json"],
            "the non-member survives as the first member of the next generation",
        )
    })

    it("T-36: a crash after REAP classifies ARCHIVED as complete and leaves the copy in place", async () => {
        const s = await scene("post-reap")
        await seedSnapshots(s, KEYS)
        const staging = await detachOnly(s)
        const published = await publish(s, staging)
        if (published.status === "failed") assert.fail(published.error)
        assert.equal(published.status, "published")
        await sweepScene(s)
        assert.equal(existsSync(staging), false, "the reap completed")

        // State file stale, corpus correct. A build that unlinks the copy here
        // has reproduced the removed CONFIRM step, and with it the schedule in
        // which a peer strips D-15's recovery name seconds after publication.
        const before = (await readdir(s.contextDirectory)).sort()
        const run = await sweepScene(s)
        assert.deepEqual((await readdir(s.contextDirectory)).sort(), before)
        assert.ok(existsSync(published.recoveryPath), "<gen>.verified stays in place")
        assert.equal(run.summary.expired, 0, "and no confirmation step runs")
    })

    it("T-8b: raw is never expired — an attempted-and-failed generation is retained forever", async () => {
        const s = await scene("never-expired")
        await seedSnapshots(s, KEYS)
        const staging = await detachOnly(s)
        // Inject a verification failure: the attempt is MADE and FAILS.
        const corrupting = {
            createDecompressor: () =>
                new Transform({
                    transform(_chunk: unknown, _encoding: unknown, callback: any) {
                        callback(null, Buffer.from("corrupt"))
                    },
                }),
        }
        const attempt = await publish(s, staging, corrupting)
        assert.equal(attempt.status, "failed")
        assert.deepEqual(await archivesIn(s), [], "no archive was produced")

        const lastKey = KEYS[2]
        // The failure must PERSIST: the sweep's own row-6 retry runs through the
        // same injected fault, so the generation stays attempted-and-failed
        // rather than quietly succeeding on retry (which would degenerate this
        // fixture into T-52's ordinary-downtime case).
        for (const days of [45, 200, 2000]) {
            const now = new Date(Date.parse("2026-06-01T02:00:00.000Z") + days * DAY_MS)
            await writeFile(
                s.maintenance.sweepStatePath(s.root),
                JSON.stringify({ activity: continuousClock(lastKey, now) }, null, 2),
                "utf8",
            )
            const run = await sweepScene(s, now, {}, corrupting)
            assert.equal(run.summary.expired, 0, `nothing expires at +${days}d`)
            assert.deepEqual(await archivesIn(s), [], `still no archive at +${days}d`)
            for (const key of KEYS) {
                assert.ok(
                    existsSync(join(staging, `${key}.json`)),
                    `${key} is retained at +${days}d`,
                )
            }
            assert.ok(
                run.channel.some((line) => /quarantined generation/i.test(line)),
                `a nonzero registry raises a high-salience warning at +${days}d`,
            )
        }

        // Retained, QUARANTINED, and reported.
        const registry = JSON.parse(
            await readFile(s.maintenance.quarantinePath(s.root), "utf8"),
        ) as { entries: { generation: string; reasonCode: string; attempts: number }[] }
        assert.equal(registry.entries.length, 1)
        assert.match(registry.entries[0].reasonCode, /archive-(attempt-failed|identity-collision)/)
        assert.ok(registry.entries[0].attempts >= 1)
        // However old it grows: the injected fault persists here too, so the
        // generation stays attempted-and-failed rather than succeeding on retry.
        const final = await sweepScene(s, new Date("2032-01-01T00:00:00.000Z"), {}, corrupting)
        assert.equal(final.summary.expired, 0)
        for (const key of KEYS) {
            assert.ok(existsSync(join(staging, `${key}.json`)), `${key} survives six years on`)
        }
        assert.ok(
            final.channel.some((line) => /quarantined generation/i.test(line)),
            "a nonzero registry raises a high-salience warning on every sweep",
        )

        // And the entry clears automatically on a later SUCCESSFUL archive.
        const recovered = await sweepScene(s, new Date("2032-01-02T00:00:00.000Z"))
        assert.equal(recovered.summary.quarantined, 0, "a successful archive clears the entry")
        assert.equal((await archivesIn(s)).length, 1)
    })

    it("T-8: tiering keys dormancy and age on the filename, never on stat mtime", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        const root = join(TEST_ROOT, `crash-${++crashCounter}-tiering`)
        const contextDirectory = join(root, "context")
        const ages = { fresh: 3, dormant: 20, old: 60 }
        const keyFor = (days: number) =>
            logPathsApi.formatSnapshotKey(new Date(NOW.getTime() - days * DAY_MS))

        for (const [name, days] of Object.entries(ages)) {
            const directory = join(contextDirectory, `ses_${name}`)
            await mkdir(directory, { recursive: true })
            await writeFile(join(directory, `${keyFor(days)}.json`), Buffer.from(`body ${name}`))
            await writeFile(
                join(directory, `${keyFor(days + 1)}.json`),
                Buffer.from(`older ${name}`),
            )
        }
        // Dormancy and age are read from the FILENAME: back-date the fresh
        // session's mtimes far past `plainDays` and assert it stays untouched.
        const freshDirectory = join(contextDirectory, "ses_fresh")
        const ancient = new Date(NOW.getTime() - 400 * DAY_MS)
        for (const name of await readdir(freshDirectory)) {
            await utimes(join(freshDirectory, name), ancient, ancient)
        }

        const sweepAt = async (now: Date) => {
            const channel: string[] = []
            const summary = await maintenance.runMaintenanceSweep({
                logger: { info: () => {}, error: () => {} },
                logRoot: root,
                retention: {
                    plainDays: 14,
                    retainDays: 45,
                    sweepIntervalHours: 0,
                    sessionCapGiB: 0,
                },
                clock: () => now,
                channel: (line) => channel.push(line),
                scheduleHeartbeat: false,
            })
            return { summary, channel }
        }

        await writeFile(
            maintenance.sweepStatePath(root),
            JSON.stringify({ activity: continuousClock(keyFor(61), NOW) }, null, 2),
            "utf8",
        )
        const first = await sweepAt(NOW)
        assert.equal(first.summary.archived, 2, "both dormant directories archive; the fresh one does not")
        assert.deepEqual(
            (await readdir(freshDirectory)).sort(),
            [`${keyFor(3)}.json`, `${keyFor(4)}.json`].sort(),
            "the non-dormant directory is untouched despite ancient mtimes",
        )

        const second = await sweepAt(NOW)
        assert.equal(second.summary.expired, 1, "only the 60-day generation's ARCHIVE expires")
        const remaining = (await readdir(contextDirectory))
            .filter((name) => logPathsApi.parseArchiveName(name) !== null)
            .map((name) => logPathsApi.parseArchiveName(name)!.sessionId)
        assert.deepEqual(remaining, ["ses_dormant"], "the 20-day archive is well short of retainDays")
        assert.ok(existsSync(freshDirectory), "and raw is never an expiry target")
    })

    it("T-53: reconciliation precedes expiry, so a partial REAP is never expired mid-flight", async () => {
        // Case A — the ordering discriminator. A crash mid-REAP just before
        // `retainDays`, then a sweep just after it.
        const s = await scene("reconcile-first")
        await seedSnapshots(s, KEYS)
        const staging = await detachOnly(s)
        const published = await publish(s, staging)
        assert.equal(published.status, "published")
        await unlink(join(staging, `${KEYS[0]}.json`))

        const past = new Date(Date.parse("2026-06-01T02:00:00.000Z") + 46 * DAY_MS)
        await writeFile(
            s.maintenance.sweepStatePath(s.root),
            JSON.stringify({ activity: continuousClock(KEYS[2], past) }, null, 2),
            "utf8",
        )
        await sweepScene(s, past)
        assert.equal(existsSync(staging), false, "the surviving subset was recognized and reaped")
        // Under expiry-first the archive would be removed while its members were
        // an unrecognized manifest subset; those members would then be
        // re-archived as a NEW generation. Asserting that NO archive remains
        // distinguishes the two orderings.
        assert.deepEqual(await archivesIn(s), [], "reconcile-then-expire leaves no new archive")

        // Case B — the quarantined conjunct: an archive is expiry-eligible only
        // when no member of its manifest is quarantined.
        const q = await scene("reconcile-quarantine")
        await seedSnapshots(q, KEYS)
        const qStaging = await detachOnly(q)
        const qPublished = await publish(q, qStaging)
        if (qPublished.status === "failed") assert.fail(qPublished.error)
        assert.equal(qPublished.status, "published")
        const corrupt = await readFile(qPublished.finalPath)
        corrupt[corrupt.length - 5] ^= 0xff
        await unlink(qPublished.finalPath)
        await unlink(qPublished.recoveryPath)
        await writeFile(qPublished.finalPath, corrupt)
        await writeFile(
            q.maintenance.sweepStatePath(q.root),
            JSON.stringify({ activity: continuousClock(KEYS[2], past) }, null, 2),
            "utf8",
        )
        const qRun = await sweepScene(q, past)
        assert.equal(qRun.summary.expired, 0, "a quarantined generation is never expired by age")
        assert.ok(existsSync(qPublished.finalPath), "the only archive of reaped data is retained")
    })

    it("T-54: the recovery name survives every sweep and is unlinked only by expiry", async () => {
        const s = await scene("retention")
        await seedSnapshots(s, KEYS)
        const staging = await detachOnly(s)
        const published = await publish(s, staging)
        if (published.status === "failed") assert.fail(published.error)
        assert.equal(published.status, "published")
        await sweepScene(s)

        // The lost-final state: <gen>.verified alone, nlink = 1. It is a
        // published-generation recovery name — not an orphan, not debris, and
        // not attempt-owned.
        await unlink(published.finalPath)
        const solitary = await lstat(published.recoveryPath, { bigint: true })
        assert.equal(solitary.nlink, 1n, "the survivor stands alone")
        await sweepScene(s)
        assert.ok(existsSync(published.finalPath), "row 3 republishes the final FROM it")
        const paired = await lstat(published.recoveryPath, { bigint: true })
        assert.equal(paired.nlink, 2n, "and the pair invariant restores nlink to 2")

        // Retention: MANY consecutive sweeps, and it exists after every one.
        for (let sweepNumber = 0; sweepNumber < 8; sweepNumber += 1) {
            await sweepScene(s)
            assert.ok(
                existsSync(published.recoveryPath),
                `<gen>.verified survives sweep ${sweepNumber + 1}`,
            )
        }

        // The R5-B1 recovery still works on the LAST sweep before expiry — the
        // concrete statement of what retention buys. Through Revision 12 the
        // copy was gone one sweep after publication, so this was unavailable for
        // the archive's remaining ~31 days.
        const almost = new Date(Date.parse("2026-06-01T02:00:00.000Z") + 44 * DAY_MS)
        await writeFile(
            s.maintenance.sweepStatePath(s.root),
            JSON.stringify({ activity: continuousClock(KEYS[2], almost) }, null, 2),
            "utf8",
        )
        await unlink(published.finalPath)
        const lateRun = await sweepScene(s, almost)
        assert.equal(lateRun.summary.expired, 0)
        assert.ok(existsSync(published.finalPath), "recovery works on the last sweep before expiry")

        // Then expiry removes it — copy BEFORE archive.
        const past = new Date(Date.parse("2026-06-01T02:00:00.000Z") + 46 * DAY_MS)
        await writeFile(
            s.maintenance.sweepStatePath(s.root),
            JSON.stringify({ activity: continuousClock(KEYS[2], past) }, null, 2),
            "utf8",
        )
        const expiry = await sweepScene(s, past)
        assert.equal(expiry.summary.expired, 1)
        assert.equal(existsSync(published.recoveryPath), false)
        assert.equal(existsSync(published.finalPath), false)
    })
})

describe("CP-044 step 8 — sweeper behaviour, responsiveness, and selection", () => {
    type Maintenance = typeof import("../lib/log-maintenance.js")

    const DAY_MS = 24 * 60 * 60 * 1000
    const NOW = new Date("2026-08-01T00:00:00.000Z")
    let behaviourCounter = 0

    function continuousClock(lastKey: string, now: Date) {
        const start = Date.parse(`${lastKey.slice(0, 10)}T00:00:00.000Z`)
        const end = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`)
        const log: { date: string; day: number }[] = []
        for (let stamp = start; stamp <= end; stamp += DAY_MS) {
            log.push({ date: new Date(stamp).toISOString().slice(0, 10), day: log.length + 1 })
        }
        return {
            activityDay: log.length,
            lastObservedDate: log[log.length - 1].date,
            floorDay: log[0].day,
            log,
        }
    }

    interface Bench {
        maintenance: Maintenance
        root: string
        contextDirectory: string
        stagingRoot: string
    }

    async function bench(label: string): Promise<Bench> {
        const maintenance = await import("../lib/log-maintenance.js")
        const root = join(TEST_ROOT, `behaviour-${++behaviourCounter}-${label}`)
        const contextDirectory = join(root, "context")
        await mkdir(contextDirectory, { recursive: true })
        return { maintenance, root, contextDirectory, stagingRoot: join(root, "staging") }
    }

    async function session(b: Bench, sessionId: string, keys: readonly string[]): Promise<string> {
        const directory = join(b.contextDirectory, sessionId)
        await mkdir(directory, { recursive: true })
        for (const key of keys) {
            await writeFile(join(directory, `${key}.json`), Buffer.from(`payload ${key}`))
        }
        return directory
    }

    function keyFor(daysBefore: number, now = NOW): string {
        return logPathsApi.formatSnapshotKey(new Date(now.getTime() - daysBefore * DAY_MS))
    }

    async function run(
        b: Bench,
        options: {
            now?: Date
            clock?: () => Date
            retention?: Record<string, number>
            hooks?: any
        } = {},
    ) {
        const channel: string[] = []
        const summary = await b.maintenance.runMaintenanceSweep({
            logger: { info: () => {}, error: () => {} },
            logRoot: b.root,
            retention: {
                plainDays: 14,
                retainDays: 45,
                sweepIntervalHours: 0,
                sessionCapGiB: 0,
                ...options.retention,
            },
            clock: options.clock ?? (() => options.now ?? NOW),
            channel: (line) => channel.push(line),
            scheduleHeartbeat: false,
            hooks: options.hooks,
        })
        return { summary, channel }
    }

    async function archives(b: Bench): Promise<string[]> {
        return (await readdir(b.contextDirectory))
            .filter((name) => logPathsApi.parseArchiveName(name) !== null)
            .sort()
    }

    it("T-10 / T-44: the sweep never blocks the loop and beats in every long phase", async () => {
        const b = await bench("responsive")
        await session(b, "ses_slow", [keyFor(30), keyFor(29)])

        let release = () => {}
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        let gated = false
        // A clock that advances one second per read, so heartbeat advancement is
        // observable rather than assumed.
        let tick = 0
        const clock = () => new Date(NOW.getTime() + tick++ * 1000)
        const beats = new Map<string, string>()

        let settled = false
        const promise = run(b, {
            clock,
            hooks: {
                afterPhase: async (phase: string) => {
                    const raw = await readFile(b.maintenance.sweepLockPath(b.root), "utf8")
                    beats.set(phase, JSON.parse(raw).heartbeatAt)
                    if (phase === "archiving" && !gated) {
                        gated = true
                        await gate
                    }
                },
            },
        }).then((value) => {
            settled = true
            return value
        })

        // Initialization returns without awaiting the sweep.
        assert.equal(settled, false)
        await Promise.resolve()
        assert.equal(settled, false, "the sweep is still in flight")
        // A host timer scheduled during the sweep still fires within tolerance:
        // a blocked loop would also stop the heartbeat and make a live owner
        // look dead, which is the whole basis of the stale threshold.
        const fired = await new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 5))
        assert.equal(fired, true, "the event loop stays responsive mid-sweep")
        assert.equal(settled, false)
        release()
        await promise

        assert.ok(beats.has("checking"), "the checking phase beats")
        assert.ok(beats.has("archiving"), "the archiving phase beats")
        assert.ok(beats.has("expiring"), "the expiring phase beats")
        const ordered = [beats.get("checking")!, beats.get("archiving")!, beats.get("expiring")!]
        assert.ok(
            Date.parse(ordered[1]) > Date.parse(ordered[0]) &&
                Date.parse(ordered[2]) > Date.parse(ordered[1]),
            `heartbeatAt advances across every long phase, got ${ordered.join(" -> ")}`,
        )
    })

    it("T-11: the sweep debounces within the interval and is idempotent over the same tree", async () => {
        const b = await bench("debounce")
        await session(b, "ses_idem", [keyFor(30), keyFor(29)])

        const first = await run(b, { retention: { sweepIntervalHours: 24 } })
        assert.equal(first.summary.status, "swept")
        assert.equal(first.summary.archived, 1)

        // Two sweeps within `sweepIntervalHours`: the second is a no-op.
        const second = await run(b, { retention: { sweepIntervalHours: 24 } })
        assert.equal(second.summary.status, "skipped")
        assert.equal(second.summary.reason, "debounced-precheck")

        // Running twice over the same tree produces identical results, no error,
        // and an already-archived session is skipped.
        const beforeThird = (await readdir(b.contextDirectory)).sort()
        const third = await run(b)
        assert.equal(third.summary.status, "swept")
        assert.equal(third.summary.archived, 0, "an already-archived generation is not re-archived")
        assert.deepEqual((await readdir(b.contextDirectory)).sort(), beforeThird)
        const fourth = await run(b)
        assert.equal(fourth.summary.archived, 0)
        assert.deepEqual((await readdir(b.contextDirectory)).sort(), beforeThird)
    })

    it("T-26: a throwing sweep releases the lock and persists BOTH streak counters", async () => {
        const b = await bench("throw")
        await session(b, "ses_throw", [keyFor(30)])
        await b.maintenance.saveSweepState(b.root, {
            residual: {
                nonDormantOverAgeBytes: 11,
                logicalCorpusBytes: 22,
                sharePct: 50,
                consecutiveSweepsAboveThreshold: 2,
            },
            staging: { unresolved: [], consecutiveUnresolvedSweeps: 1, backpressureActive: false },
        })

        const boom = new Error("injected sweep failure")
        await assert.rejects(
            () =>
                run(b, {
                    hooks: {
                        afterPhase: (phase: string) => {
                            if (phase === "checking") throw boom
                        },
                    },
                }),
            (error: unknown) => error === boom,
            "the original error propagates unchanged",
        )

        assert.equal(
            existsSync(b.maintenance.sweepLockPath(b.root)),
            false,
            "the lock is released on the throwing path",
        )
        // A FRESH sweeper reloads from disk: an in-memory count would reset, and
        // backpressure could never engage in exactly the circumstance it exists
        // for.
        const reloaded = await b.maintenance.loadSweepState(b.root)
        assert.match(reloaded.lastError ?? "", /injected sweep failure/)
        assert.equal(reloaded.residual?.consecutiveSweepsAboveThreshold, 2)
        assert.equal(reloaded.staging?.consecutiveUnresolvedSweeps, 1)
    })

    it("T-37: a session resumed after archiving archives again under a disjoint name", async () => {
        const b = await bench("resume")
        const directory = await session(b, "ses_resume", [keyFor(40), keyFor(39)])
        await run(b)
        const firstArchive = (await archives(b))[0]
        assert.ok(firstArchive !== undefined)
        assert.deepEqual(await readdir(directory), [], "the generation was reaped")

        // saveContext recreates the live directory with new snapshots.
        for (const key of [keyFor(20), keyFor(19)]) {
            await writeFile(join(directory, `${key}.json`), Buffer.from(`resumed ${key}`))
        }
        await run(b)
        const both = await archives(b)
        assert.equal(both.length, 2, "the resumed segment archives normally")
        assert.ok(both.includes(firstArchive), "the old archive is untouched")
        const bounds = both.map((name) => logPathsApi.parseArchiveName(name)!)
        assert.notEqual(bounds[0].firstKey, bounds[1].firstKey, "the names are disjoint")
        assert.ok(existsSync(directory), "and neither is expired as raw")
    })

    it("T-38 / T-49: a write landing after the freeze survives, and the reap cannot reach it", async () => {
        const b = await bench("post-freeze")
        const sessionId = "ses_freeze"
        const directory = await session(b, sessionId, [keyFor(30), keyFor(29)])

        const scan = await b.maintenance.scanSnapshotSession({
            logRoot: b.root,
            sessionId,
            plainDays: 14,
            sessionCapGiB: 0,
            now: NOW,
        })
        const selection = b.maintenance.selectSnapshotGeneration(scan)
        assert.ok(selection !== null)
        const staging = await b.maintenance.createGenerationStagingDirectory(b.root, sessionId)
        assert.equal((await b.maintenance.detachFrozenSelection(selection!, staging)).status, "detached")
        const published = await b.maintenance.archiveDetachedGeneration({
            logRoot: b.root,
            contextDirectory: b.contextDirectory,
            stagingDirectory: staging,
            sessionId,
            logger: { info: () => {}, error: () => {} },
        })
        assert.equal(published.status, "published")

        // T-38: a new snapshot written after the freeze.
        const newcomer = join(directory, `${keyFor(1)}.json`)
        await writeFile(newcomer, Buffer.from("written after the manifest froze"))
        // T-49, the R5-B2 barrier: rewrite a file at a MANIFEST pathname. After
        // detach that pathname no longer exists in the live tree, so this creates
        // a NEW live object that is never a deletion candidate.
        const rebound = join(directory, `${keyFor(30)}.json`)
        await writeFile(rebound, Buffer.from("REPLACEMENT BYTES"))

        await run(b)

        assert.ok(existsSync(newcomer), "the post-freeze write survives the reap")
        assert.ok(existsSync(rebound), "and so do the rebound pathname's replacement bytes")
        assert.deepEqual(
            await readFile(rebound, "utf8"),
            "REPLACEMENT BYTES",
            "Revision 5 deletes this file; detach makes it structurally unreachable",
        )
        assert.ok(existsSync(directory), "the live directory is not removed")
        // The archive holds the ORIGINAL bytes for that key, not the replacement.
        const archiveName = (await archives(b)).find((name) =>
            name.startsWith(`${sessionId}.`),
        )!
        const frames = new Map<string, Buffer>()
        for await (const frame of b.maintenance.decodeSnapshotArchive(
            join(b.contextDirectory, archiveName),
        )) {
            frames.set(frame.name, frame.content)
        }
        assert.equal(frames.get(`${keyFor(30)}.json`)?.toString(), `payload ${keyFor(30)}`)
    })

    it("T-50: a partial detach is a valid state, not a broken one", async () => {
        const b = await bench("partial-detach")
        const sessionId = "ses_partial"
        const keys = [keyFor(33), keyFor(32), keyFor(31), keyFor(30)]
        const directory = await session(b, sessionId, keys)

        const scan = await b.maintenance.scanSnapshotSession({
            logRoot: b.root,
            sessionId,
            plainDays: 14,
            sessionCapGiB: 0,
            now: NOW,
        })
        const selection = b.maintenance.selectSnapshotGeneration(scan)
        const staging = await b.maintenance.createGenerationStagingDirectory(b.root, sessionId)
        // Crash midway through the per-file rename loop.
        await assert.rejects(() =>
            b.maintenance.detachFrozenSelection(selection!, staging, {
                afterIdentityCheck: async (_candidate, index) => {
                    if (index === 2) throw new Error("crash mid-detach")
                },
            }),
        )

        const staged = (await readdir(staging)).sort()
        const live = (await readdir(directory)).sort()
        assert.equal(staged.length, 2, "some objects are in staging")
        assert.equal(live.length, 2, "and some are still live")
        // Rename is atomic per file, so no object is ever in both places.
        for (const name of staged) assert.equal(live.includes(name), false, `${name} is not in both`)

        await run(b)
        const produced = await archives(b)
        assert.equal(produced.length, 2, "the staging subset and the remainder each archive")
        const bounds = produced.map((name) => logPathsApi.parseArchiveName(name)!)
        assert.notEqual(bounds[0].firstKey, bounds[1].firstKey, "as two disjoint generations")
    })

    it("T-51: dormancy is the selection unit, the residual is reported, and the list is frozen", async () => {
        // (a) Dormant -> the whole directory archives, and the live directory
        //     is left in place for a possible resume.
        const dormant = await bench("dormant")
        const dormantDirectory = await session(dormant, "ses_dormant", [keyFor(20), keyFor(21)])
        const dormantRun = await run(dormant)
        assert.equal(dormantRun.summary.archived, 1)
        assert.equal((await archives(dormant)).length, 1)
        assert.ok(existsSync(dormantDirectory), "the live directory is not removed")

        // (b) Not dormant -> untouched, and REPORTED. This is the accepted,
        //     measured, disclosed residual; the test's job is to prove it is
        //     visible rather than silent.
        const live = await bench("non-dormant")
        const liveDirectory = await session(live, "ses_live", [keyFor(20), keyFor(21), keyFor(0)])
        const liveRun = await run(live)
        assert.equal(liveRun.summary.archived, 0, "nothing is detached")
        assert.equal((await readdir(liveDirectory)).length, 3, "the directory is untouched")
        assert.equal(liveRun.summary.nonDormant.length, 1)
        const residual = liveRun.summary.nonDormant[0]
        assert.equal(residual.sessionId, "ses_live")
        assert.equal(residual.files, 2, "two over-age snapshots")
        assert.ok(residual.bytes > 0)
        assert.ok(residual.oldestAgeDays > 20)
        const state = await live.maintenance.loadSweepState(live.root)
        assert.ok((state.residual?.sharePct ?? 0) > 0, "and the share D-16 is stated against")

        // (c) The frozen list is frozen.
        const frozen = await bench("frozen-list")
        const sessionId = "ses_frozen"
        const frozenDirectory = await session(frozen, sessionId, [keyFor(30), keyFor(29)])
        const scan = await frozen.maintenance.scanSnapshotSession({
            logRoot: frozen.root,
            sessionId,
            plainDays: 14,
            sessionCapGiB: 0,
            now: NOW,
        })
        const selection = frozen.maintenance.selectSnapshotGeneration(scan)
        assert.equal(selection!.candidates.length, 2)
        // A producer writes between the scan and the detach.
        const newcomer = join(frozenDirectory, `${keyFor(28)}.json`)
        await writeFile(newcomer, Buffer.from("arrived after the scan"))
        const staging = await frozen.maintenance.createGenerationStagingDirectory(
            frozen.root,
            sessionId,
        )
        const detached = await frozen.maintenance.detachFrozenSelection(selection!, staging)
        assert.equal(detached.detached.length, 2, "detach iterates the scan-time list")
        assert.ok(existsSync(newcomer), "the new file is not detached")

        // The negative case: a RE-ENUMERATING implementation captures it. That is
        // the race the contract forbids, and a build that passes without this
        // check has not been tested for it.
        const reEnumerated = await frozen.maintenance.scanSnapshotSession({
            logRoot: frozen.root,
            sessionId,
            plainDays: 14,
            sessionCapGiB: 0,
            now: NOW,
        })
        const reSelection = frozen.maintenance.selectSnapshotGeneration(reEnumerated)
        assert.equal(
            reSelection!.candidates.some((c) => c.name === `${keyFor(28)}.json`),
            true,
            "re-enumeration WOULD capture the mid-sweep write",
        )
    })

    it("T-52 / T-46: downtime never quarantines, and expiry keys on <lastKey>, not mtime", async () => {
        // T-52: a 60-day generation with no archive and no prior attempt is
        // ATTEMPTED, succeeds, and is not quarantined.
        const b = await bench("downtime")
        await session(b, "ses_down", [keyFor(61), keyFor(60)])
        await writeFile(
            b.maintenance.sweepStatePath(b.root),
            JSON.stringify({ activity: continuousClock(keyFor(61), NOW) }, null, 2),
            "utf8",
        )
        const first = await run(b)
        assert.equal(first.summary.archived, 1, "any-age archiving is attempted")
        assert.equal(first.summary.quarantined, 0, "age alone never quarantines")
        assert.equal(first.summary.expired, 0, "and never on the sweep that created it")
        assert.equal((await archives(b)).length, 1)

        // T-46: the boundary is the generation's own <lastKey>. Back-date the
        // archive file's mtime by a decade to prove mtime is not consulted.
        const archiveName = (await archives(b))[0]
        const archivePath = join(b.contextDirectory, archiveName)
        const ancient = new Date("2016-01-01T00:00:00.000Z")
        await utimes(archivePath, ancient, ancient)
        const lastKey = logPathsApi.parseArchiveName(archiveName)!.lastKey
        const lastKeyMs = logPathsApi.snapshotKeyToInstantMs(lastKey)

        for (const [label, offset, expected] of [
            ["retainDays - eps", 45 * DAY_MS - 60_000, 0],
            ["exactly retainDays", 45 * DAY_MS, 1],
        ] as const) {
            const at = new Date(lastKeyMs + offset)
            await writeFile(
                b.maintenance.sweepStatePath(b.root),
                JSON.stringify({ activity: continuousClock(lastKey, at) }, null, 2),
                "utf8",
            )
            const run2 = await run(b, { now: at })
            assert.equal(
                run2.summary.expired,
                expected,
                `${label}: a decade-old mtime does not bring expiry forward`,
            )
            if (expected === 0) assert.equal((await archives(b)).length, 1)
        }
        assert.deepEqual(await archives(b), [], "and retainDays + eps has already removed it")
    })
})

describe("CP-044 step 8 — quarantine, stranded parts, and archive identity", () => {
    type Maintenance = typeof import("../lib/log-maintenance.js")

    const DAY_MS = 24 * 60 * 60 * 1000
    const NOW = new Date("2026-08-01T00:00:00.000Z")
    let qCounter = 0

    interface Bench {
        maintenance: Maintenance
        root: string
        contextDirectory: string
        stagingRoot: string
    }

    async function bench(label: string): Promise<Bench> {
        const maintenance = await import("../lib/log-maintenance.js")
        const root = join(TEST_ROOT, `quar-${++qCounter}-${label}`)
        const contextDirectory = join(root, "context")
        await mkdir(contextDirectory, { recursive: true })
        return { maintenance, root, contextDirectory, stagingRoot: join(root, "staging") }
    }

    function keyFor(daysBefore: number): string {
        return logPathsApi.formatSnapshotKey(new Date(NOW.getTime() - daysBefore * DAY_MS))
    }

    async function session(b: Bench, sessionId: string, keys: readonly string[]): Promise<string> {
        const directory = join(b.contextDirectory, sessionId)
        await mkdir(directory, { recursive: true })
        for (const key of keys) {
            await writeFile(join(directory, `${key}.json`), Buffer.from(`payload ${key}`))
        }
        return directory
    }

    async function run(b: Bench, options: { now?: Date; verifier?: any } = {}) {
        const channel: string[] = []
        const summary = await b.maintenance.runMaintenanceSweep({
            logger: { info: () => {}, error: () => {} },
            logRoot: b.root,
            retention: { plainDays: 14, retainDays: 45, sweepIntervalHours: 0, sessionCapGiB: 0 },
            clock: () => options.now ?? NOW,
            channel: (line) => channel.push(line),
            scheduleHeartbeat: false,
            verifier: options.verifier,
        })
        return { summary, channel }
    }

    async function archives(b: Bench): Promise<string[]> {
        return (await readdir(b.contextDirectory))
            .filter((name) => logPathsApi.parseArchiveName(name) !== null)
            .sort()
    }

    const corrupting = {
        createDecompressor: () =>
            new Transform({
                transform(_chunk: unknown, _encoding: unknown, callback: any) {
                    callback(null, Buffer.from("corrupt"))
                },
            }),
    }

    it("T-62: a stranded .part is counted and reported, and otherwise untouched", async () => {
        const b = await bench("stranded-parts")
        const directory = await session(b, "ses_parts", [keyFor(30), keyFor(29)])

        // The fixtures vary only what the superseded triage used to branch on.
        const parts: { path: string; bytes: Buffer }[] = []
        const add = async (label: string, body: Buffer, ageDays?: number) => {
            const path = join(directory, `${keyFor(28)}.${label}-${randomUUID()}.part`)
            await writeFile(path, body)
            if (ageDays !== undefined) {
                const aged = new Date(NOW.getTime() - ageDays * DAY_MS)
                await utimes(path, aged, aged)
            }
            parts.push({ path, bytes: body })
        }
        await add("complete", Buffer.from('{"complete":true}'), 40)
        await add("truncated", Buffer.from('{"truncated":'), 40)
        await add("ancient", Buffer.from('{"old":true}'), 900)
        await add("fresh", Buffer.from('{"fresh":true}'))
        await add("foreign-host", Buffer.from('{"host":"another-machine"}'), 5)
        // One whose writing process is still alive and holding the handle.
        const openPath = join(directory, `${keyFor(28)}.open-${randomUUID()}.part`)
        const handle = await open(openPath, "w")
        await handle.write(Buffer.from('{"open":true}'))
        parts.push({ path: openPath, bytes: Buffer.from('{"open":true}') })

        try {
            const result = await run(b)

            // Counted, with path, bytes, and age of the oldest.
            assert.equal(result.summary.strandedParts.count, parts.length)
            assert.ok(result.summary.strandedParts.bytes > 0)
            assert.ok(
                result.summary.strandedParts.oldestAgeDays > 800,
                "the age of the oldest is reported",
            )

            for (const part of parts) {
                // Revision 8's delete-every-stale-.part rule destroys the
                // complete and ancient files here; Revisions 9 and 10 publish or
                // republish one. Every fixture asserts the same global property.
                assert.ok(existsSync(part.path), `${part.path} is still in place`)
                assert.deepEqual(
                    await readFile(part.path),
                    part.bytes,
                    "byte-identical: never read, written, published, or truncated",
                )
            }

            // Not selectable, ever: no .part reaches selection, a manifest, or a
            // frame, and none was published to a final name.
            const produced = await archives(b)
            assert.equal(produced.length, 1)
            const frames: string[] = []
            for await (const frame of b.maintenance.decodeSnapshotArchive(
                join(b.contextDirectory, produced[0]),
            )) {
                frames.push(frame.name)
            }
            assert.deepEqual(frames.sort(), [`${keyFor(30)}.json`, `${keyFor(29)}.json`].sort())
            for (const name of await readdir(directory)) {
                assert.equal(
                    name.endsWith(".part") || logPathsApi.parseSnapshotName(name) !== null,
                    true,
                    `${name} was neither published nor renamed`,
                )
            }
            // Never quarantined: a .part has neither a generation nor an attempt.
            assert.equal(result.summary.quarantined, 0)
        } finally {
            await handle.close()
        }
    })

    it("T-55: quarantine is durable, fully recorded, alarming, and self-clearing", async () => {
        const b = await bench("quarantine-record")
        await session(b, "ses_quar", [keyFor(30), keyFor(29)])

        const failed = await run(b, { verifier: corrupting })
        assert.equal(failed.summary.quarantined, 1)
        assert.deepEqual(await archives(b), [], "no archive was produced")

        const registry = JSON.parse(
            await readFile(b.maintenance.quarantinePath(b.root), "utf8"),
        ) as { entries: Record<string, unknown>[] }
        assert.equal(registry.entries.length, 1)
        const entry = registry.entries[0]
        for (const field of [
            "generation",
            "sessionId",
            "firstKey",
            "lastKey",
            "location",
            "bytes",
            "ageDays",
            "attempts",
            "firstFailureAt",
            "lastFailureAt",
            "reasonCode",
            "reason",
        ]) {
            assert.ok(field in entry, `the registry records ${field}`)
        }
        assert.equal(entry.sessionId, "ses_quar")
        assert.match(String(entry.location), /staging/)
        assert.ok(Number(entry.attempts) >= 1)
        assert.ok(
            failed.channel.some((line) => /quarantined generation/i.test(line)),
            "a nonzero registry raises a high-salience warning",
        )

        // The attempt count accumulates while the failure persists.
        const again = await run(b, { verifier: corrupting })
        const second = JSON.parse(
            await readFile(b.maintenance.quarantinePath(b.root), "utf8"),
        ) as { entries: { attempts: number }[] }
        assert.ok(second.entries[0].attempts > Number(entry.attempts), "attempts accumulate")
        assert.ok(again.summary.quarantined >= 1)

        // No quarantined original is ever deleted, and a later successful
        // archive clears the entry automatically.
        const cleared = await run(b)
        assert.equal(cleared.summary.quarantined, 0)
        assert.equal((await archives(b)).length, 1)
        const emptied = JSON.parse(
            await readFile(b.maintenance.quarantinePath(b.root), "utf8"),
        ) as { entries: unknown[] }
        assert.deepEqual(emptied.entries, [])
    })

    it("T-58: a registry write failure is an observability defect, not a safety defect", async () => {
        const b = await bench("registry-failure")
        await session(b, "ses_reg", [keyFor(30), keyFor(29)])
        // Make the atomic replacement fail: occupy the registry path with a
        // directory so the rename cannot land.
        await mkdir(b.maintenance.quarantinePath(b.root), { recursive: true })

        const failed = await run(b, { verifier: corrupting })
        assert.ok(
            failed.channel.some((line) => /quarantine registry write failed/.test(line)),
            "the failure is reported on the debug-independent channel",
        )
        // No snapshot is at risk: the generation remains in discoverable staging.
        const stagingDirectories = await readdir(b.stagingRoot)
        assert.equal(stagingDirectories.length, 1)
        const survivors = await readdir(join(b.stagingRoot, stagingDirectories[0]))
        assert.ok(survivors.includes(`${keyFor(30)}.json`))
        assert.ok(survivors.includes(`${keyFor(29)}.json`))

        // Eligibility recomputes from the filesystem rather than from the
        // registry, so the generation is retried and the entry is rebuilt once
        // the registry path is writable again.
        await rm(b.maintenance.quarantinePath(b.root), { recursive: true, force: true })
        const retried = await run(b, { verifier: corrupting })
        assert.equal(retried.summary.quarantined, 1)
        const rebuilt = JSON.parse(
            await readFile(b.maintenance.quarantinePath(b.root), "utf8"),
        ) as { entries: unknown[] }
        assert.equal(rebuilt.entries.length, 1, "the entry is rebuilt on the next sweep")

        // And the generation still archives successfully once the fault clears.
        const recovered = await run(b)
        assert.equal((await archives(b)).length, 1)
        assert.equal(recovered.summary.quarantined, 0)
    })

    it("T-61: all three EEXIST branches, and the attempt-owned copy's two outcomes", async () => {
        const sessionId = "ses_identity"
        const keys = [keyFor(30), keyFor(29)]

        async function stage(b: Bench, bodies: (key: string) => Buffer): Promise<string> {
            const staging = await b.maintenance.createGenerationStagingDirectory(b.root, sessionId)
            for (const key of keys) await writeFile(join(staging, `${key}.json`), bodies(key))
            return staging
        }
        const publishFrom = async (b: Bench, staging: string) =>
            await b.maintenance.archiveDetachedGeneration({
                logRoot: b.root,
                contextDirectory: b.contextDirectory,
                stagingDirectory: staging,
                sessionId,
                logger: { info: () => {}, error: () => {} },
            })

        // (a) Identical manifest -> reconciles. This is the crashed-own-attempt
        //     and concurrent-duplicate path, and it is load-bearing: a build that
        //     quarantines here has broken ordinary recovery, not achieved safety.
        const same = await bench("eexist-identical")
        const sharedStaging = await stage(same, (key) => Buffer.from(`payload ${key}`))
        const first = await publishFrom(same, sharedStaging)
        if (first.status === "failed") assert.fail(first.error)
        assert.equal(first.status, "published")
        // Retrying the SAME detached generation — the crashed-own-attempt path.
        const second = await publishFrom(same, sharedStaging)
        assert.equal(second.status, "already-published", "an exact match reconciles")
        assert.equal((await archives(same)).length, 1, "and never duplicates")
        assert.equal(second.promotion.kind, "preexisting", "(e) records that it did not create it")

        // The retry's own temp is dominated debris once a verified final and
        // recovery copy exist. The sweeper discards it under postcondition 2 —
        // and the generation reconciles and reaps rather than quarantining.
        assert.ok(existsSync(second.tempPath!), "the retry leaves its temp for reconciliation")
        const reconciled = await run(same)
        assert.equal(existsSync(second.tempPath!), false, "the sweeper discards its temp")
        assert.equal(reconciled.summary.quarantined, 0, "an exact match never quarantines")
        assert.equal(reconciled.summary.reaped, 1, "it verifies in full, then reaps")
        assert.equal((await archives(same)).length, 1)
        assert.ok(existsSync(first.recoveryPath), "and retains the recovery name")

        // (b) Differing manifest -> quarantine, and the attempt-owned copy is
        //     unlinked before returning.
        const differing = await bench("eexist-differing")
        const plantedStaging = await stage(differing, (key) => Buffer.from(`ORIGINAL ${key}`))
        const planted = await publishFrom(differing, plantedStaging)
        if (planted.status === "failed") assert.fail(planted.error)
        assert.equal(planted.status, "published")
        const plantedBytes = await readFile(planted.finalPath)
        // Remove the recovery name so this attempt genuinely creates its own at (e).
        await unlink(planted.recoveryPath)
        const collidingStaging = await stage(differing, (key) => Buffer.from(`DIFFERENT ${key}`))
        const colliding = await publishFrom(differing, collidingStaging)
        assert.equal(colliding.status, "failed")
        if (colliding.status !== "failed") assert.fail("a differing manifest must fail closed")
        assert.equal(colliding.reason, "publication-collision")
        assert.deepEqual(
            await readFile(planted.finalPath),
            plantedBytes,
            "link never overwrites the planted archive",
        )
        assert.equal(
            existsSync(planted.recoveryPath),
            false,
            "the <gen>.verified this attempt promoted at (e) is unlinked before returning",
        )
        // No second name is taken anywhere: no <sha8>, ordinal, or digest suffix.
        for (const name of await readdir(differing.contextDirectory)) {
            assert.ok(
                logPathsApi.parseArchiveName(name) !== null || name.endsWith(".verified") || !name.includes("."),
                `${name} is not a disambiguated second name`,
            )
        }
        assert.equal((await archives(differing)).length, 1)
        // The detached originals are retained.
        assert.equal((await readdir(collidingStaging)).sort().length, keys.length)

        // The negative: with the copy PRE-EXISTING, (e) takes the EEXIST branch,
        // the name is not attempt-owned, and it must be left in place.
        const preexisting = await bench("eexist-preexisting")
        const baseStaging = await stage(preexisting, (key) => Buffer.from(`ORIGINAL ${key}`))
        const base = await publishFrom(preexisting, baseStaging)
        if (base.status === "failed") assert.fail(base.error)
        assert.equal(base.status, "published")
        const collide2 = await stage(preexisting, (key) => Buffer.from(`DIFFERENT ${key}`))
        const attempt2 = await publishFrom(preexisting, collide2)
        assert.equal(attempt2.status, "failed")
        assert.ok(
            existsSync(base.recoveryPath),
            "a name this attempt did not create is left in place and reported",
        )

        // (c) An unreadable existing archive -> quarantine, not overwrite and not
        //     a guessed alternative.
        const unreadable = await bench("eexist-unreadable")
        const probeStaging = await stage(unreadable, (key) => Buffer.from(`payload ${key}`))
        const name = logPathsApi.formatArchiveName({
            sessionId,
            firstKey: keys[0],
            lastKey: keys[1],
        })
        await writeFile(join(unreadable.contextDirectory, name), Buffer.from("not a container"))
        const blocked = await publishFrom(unreadable, probeStaging)
        assert.equal(blocked.status, "failed")
        if (blocked.status !== "failed") assert.fail("an unreadable archive must fail closed")
        assert.match(blocked.reason, /existing-archive-unreadable|publication-collision/)
        assert.deepEqual(
            await readFile(join(unreadable.contextDirectory, name), "utf8"),
            "not a container",
            "the unreadable occupant is untouched",
        )
        assert.equal((await readdir(probeStaging)).length >= keys.length, true, "originals retained")
    })
})

describe("CP-044 step 8 — interior keys, trigger barrier, and the backdating detectors", () => {
    type Maintenance = typeof import("../lib/log-maintenance.js")

    const DAY_MS = 24 * 60 * 60 * 1000
    const NOW = new Date("2026-08-01T00:00:00.000Z")
    let dCounter = 0

    interface Bench {
        maintenance: Maintenance
        root: string
        contextDirectory: string
        stagingRoot: string
    }

    async function bench(label: string): Promise<Bench> {
        const maintenance = await import("../lib/log-maintenance.js")
        const root = join(TEST_ROOT, `detect-${++dCounter}-${label}`)
        const contextDirectory = join(root, "context")
        await mkdir(contextDirectory, { recursive: true })
        return { maintenance, root, contextDirectory, stagingRoot: join(root, "staging") }
    }

    function keyFor(daysBefore: number, base = NOW): string {
        return logPathsApi.formatSnapshotKey(new Date(base.getTime() - daysBefore * DAY_MS))
    }

    async function stageWith(b: Bench, sessionId: string, names: readonly string[]): Promise<string> {
        const staging = await b.maintenance.createGenerationStagingDirectory(b.root, sessionId)
        for (const name of names) await writeFile(join(staging, name), Buffer.from(`body ${name}`))
        return staging
    }

    async function publishFrom(b: Bench, sessionId: string, staging: string) {
        return await b.maintenance.archiveDetachedGeneration({
            logRoot: b.root,
            contextDirectory: b.contextDirectory,
            stagingDirectory: staging,
            sessionId,
            logger: { info: () => {}, error: () => {} },
        })
    }

    async function run(b: Bench, options: { now?: Date; retention?: Record<string, number> } = {}) {
        const channel: string[] = []
        const summary = await b.maintenance.runMaintenanceSweep({
            logger: { info: () => {}, error: () => {} },
            logRoot: b.root,
            retention: {
                plainDays: 14,
                retainDays: 45,
                sweepIntervalHours: 0,
                sessionCapGiB: 0,
                ...options.retention,
            },
            clock: () => options.now ?? NOW,
            channel: (line) => channel.push(line),
            scheduleHeartbeat: false,
        })
        return { summary, channel }
    }

    async function archives(b: Bench): Promise<string[]> {
        return (await readdir(b.contextDirectory))
            .filter((name) => logPathsApi.parseArchiveName(name) !== null)
            .sort()
    }

    it("T-71: interior key reuse is invisible to D-19 and is caught before publication", async () => {
        const b = await bench("interior-key")
        const sessionId = "ses_interior"
        const K = `${keyFor(40)}.json`
        const L = `${keyFor(39)}.json`

        // Generation B = {K} publishes first, as <K>__<K>.
        const first = await publishFrom(b, sessionId, await stageWith(b, sessionId, [K]))
        if (first.status === "failed") assert.fail(first.error)
        assert.equal(first.status, "published")

        // Generation A = {K, L} shares the INTERIOR key K but differs at its
        // endpoints, so the two final names never collide.
        const stagingA = await stageWith(b, sessionId, [K, L])
        const second = await publishFrom(b, sessionId, stagingA)
        assert.equal(second.status, "failed")
        if (second.status !== "failed") assert.fail("interior reuse must fail closed")
        assert.equal(second.reason, "duplicate-frame-name")
        assert.notEqual(second.archiveName, first.archiveName, "the endpoint keys differ")
        assert.equal(
            existsSync(join(b.contextDirectory, second.archiveName!)),
            false,
            "no final-name EEXIST occurs — D-19 is structurally blind here",
        )
        assert.ok(existsSync(first.finalPath), "the existing archive is untouched")
        for (const name of [K, L]) {
            assert.ok(existsSync(join(stagingA, name)), `${name} is retained`)
        }

        // This branch returns without removing its own unverified temp (unlike
        // stage-failed and verification-failed, which both do). That is safe —
        // §5.3.7 row 4 discards it once past the stale threshold — but it leaves
        // the generation presenting as row 4 rather than row 6. Clear it so the
        // retry that quarantines actually runs.
        for (const name of await readdir(stagingA)) {
            if (name.endsWith(".tmp")) await unlink(join(stagingA, name))
        }

        // The sweep reports it and quarantines rather than merging.
        const swept = await run(b)
        assert.ok(swept.summary.quarantined >= 1, "the retry quarantines rather than merging")
        for (const name of [K, L]) {
            assert.ok(existsSync(join(stagingA, name)), `${name} is still retained`)
        }
        const registry = JSON.parse(
            await readFile(b.maintenance.quarantinePath(b.root), "utf8"),
        ) as { entries: { reasonCode: string }[] }
        assert.equal(registry.entries[0].reasonCode, "archive-identity-collision")

        // The comparison reads the uncompressed header index only.
        const moduleDir = fileURLToPath(new URL("../lib/log-maintenance/", import.meta.url))
        const detectors = await readFile(join(moduleDir, "detectors.ts"), "utf8")
        assert.equal(/createBrotliDecompress|decodeSnapshotArchive/.test(detectors), false)
        assert.ok(/readArchiveHeaderIndex/.test(detectors))
    })

    it("T-72: the trigger is decided once at scan and never re-evaluated mid-sweep", async () => {
        const b = await bench("trigger-barrier")
        const sessionId = "ses_cap"
        const directory = join(b.contextDirectory, sessionId)
        await mkdir(directory, { recursive: true })

        // Five calendar days, four 200-byte snapshots each: 4000 bytes total.
        const base = new Date("2026-07-20T12:00:00.000Z")
        for (let day = 0; day < 5; day += 1) {
            for (let slot = 0; slot < 4; slot += 1) {
                const at = new Date(base.getTime() + day * DAY_MS + slot * 60_000)
                await writeFile(
                    join(directory, `${logPathsApi.formatSnapshotKey(at)}.json`),
                    Buffer.alloc(200, 0x61),
                )
            }
        }
        const capGiB = 3000 / 1024 ** 3

        // Scan 1: live (newest one day old) and over cap.
        const liveAt = new Date(base.getTime() + 5 * DAY_MS)
        const capScan = await b.maintenance.scanSnapshotSession({
            logRoot: b.root,
            sessionId,
            plainDays: 14,
            sessionCapGiB: capGiB,
            now: liveAt,
        })
        assert.equal(capScan.dormantAtScan, false)
        assert.equal(capScan.overCapAtScan, true)
        assert.equal(capScan.trigger, "cap", "live-and-over-cap decides the cap trigger")

        const capSelection = b.maintenance.selectSnapshotGeneration(capScan)
        assert.ok(capSelection !== null)
        assert.equal(capSelection!.trigger, "cap")
        // Whole calendar days only, oldest first, and the most recent 2 days are
        // never selected.
        assert.equal(capSelection!.selectedDays.length, 3)
        assert.equal(capSelection!.protectedDays.length, 2)
        assert.equal(capSelection!.candidates.length, 12, "no day is split")
        for (const day of capSelection!.protectedDays) {
            assert.equal(capSelection!.selectedDays.includes(day), false)
        }

        // The barrier: selection consumes ONLY the immutable scan record, so a
        // directory crossing `plainDays` mid-sweep cannot be re-evaluated into
        // the dormancy path. Revision 16 admitted two conforming implementations
        // here; this asserts the outcome, not merely the absence of a crash.
        assert.equal(b.maintenance.selectSnapshotGeneration.length, 1, "selection takes no clock")
        const staging = await b.maintenance.createGenerationStagingDirectory(b.root, sessionId)
        const detached = await b.maintenance.detachFrozenSelection(capSelection!, staging)
        assert.equal(detached.status, "detached")
        assert.equal(detached.detached.length, 12, "exactly one generation, from the frozen list")
        const capNames = new Set(capSelection!.candidates.map((c) => c.name))

        const published = await publishFrom(b, sessionId, staging)
        if (published.status === "failed") assert.fail(published.error)
        assert.equal(published.status, "published")
        assert.equal((await archives(b)).length, 1, "exactly one generation is produced")

        // The NEXT sweep observes it dormant and takes the remainder whole.
        const dormantAt = new Date(base.getTime() + 40 * DAY_MS)
        const dormantScan = await b.maintenance.scanSnapshotSession({
            logRoot: b.root,
            sessionId,
            plainDays: 14,
            sessionCapGiB: capGiB,
            now: dormantAt,
        })
        assert.equal(dormantScan.trigger, "dormancy")
        const wholeSelection = b.maintenance.selectSnapshotGeneration(dormantScan)
        assert.equal(wholeSelection!.candidates.length, 8, "the remaining two days, taken whole")
        for (const candidate of wholeSelection!.candidates) {
            assert.equal(capNames.has(candidate.name), false, "no overlapping rename set")
        }
    })

    it("T-73: the post-publication duplicate scan closes what the pre-publication scan races", async () => {
        const b = await bench("post-publication")
        const sessionId = "ses_race"
        const K = `${keyFor(40)}.json`
        const L = `${keyFor(39)}.json`

        // Sweeper A publishes <K>__<L>, keeping its detached originals.
        const stagingA = await stageWith(b, sessionId, [K, L])
        const a = await publishFrom(b, sessionId, stagingA)
        if (a.status === "failed") assert.fail(a.error)
        assert.equal(a.status, "published")

        // Sweeper B's generation <K>__<K> is built elsewhere and linked in,
        // seeding the exact end state the simultaneous-prepublication race
        // produces: both pre-publication scans passed because neither new final
        // existed when they ran.
        const side = await bench("post-publication-peer")
        const peer = await publishFrom(side, sessionId, await stageWith(side, sessionId, [K]))
        if (peer.status === "failed") assert.fail(peer.error)
        const peerName = peer.archiveName
        await writeFile(join(b.contextDirectory, peerName), await readFile(peer.finalPath))

        assert.notEqual(peerName, a.archiveName, "endpoints differ, so no EEXIST can occur")
        assert.equal((await archives(b)).length, 2)

        // A fresh scan after the link detects the duplicate interior key, because
        // final links linearize.
        const swept = await run(b)
        assert.ok(swept.summary.quarantined >= 1, "it quarantines and reports")
        const registry = JSON.parse(
            await readFile(b.maintenance.quarantinePath(b.root), "utf8"),
        ) as { entries: { generation: string; reason: string; reasonCode: string }[] }
        assert.ok(registry.entries.length >= 1)
        assert.ok(
            registry.entries.some((entry) => /duplicate interior frame name/.test(entry.reason)),
            "the reason names the duplicate interior key",
        )
        assert.equal(registry.entries[0].reasonCode, "archive-identity-collision")
        // It retains that generation's detached originals rather than reaping.
        assert.deepEqual((await readdir(stagingA)).sort(), [K, L].sort())
        assert.equal((await archives(b)).length, 2, "and deletes no archive")

        // Second seed: the recovery path does not depend on the crashing
        // process. A later sweep's all-existing-archive scan finds the same
        // duplicate, idempotently.
        const later = await run(b)
        assert.ok(later.summary.quarantined >= 1)
        assert.deepEqual((await readdir(stagingA)).sort(), [K, L].sort())
        assert.equal((await archives(b)).length, 2)
        // No new per-generation state beyond the registry entry.
        assert.equal(existsSync(join(b.contextDirectory, `${a.archiveName}.dup`)), false)
    })

    it("T-74: a non-monotonic key against the session's archived high-water is flagged and retained", async () => {
        // Control first: a resumed session whose new keys are strictly greater
        // than every archived <lastKey> raises no flag and archives normally.
        const control = await bench("high-water-control")
        const controlDirectory = join(control.contextDirectory, "ses_hw")
        await mkdir(controlDirectory, { recursive: true })
        for (const key of [keyFor(60), keyFor(59)]) {
            await writeFile(join(controlDirectory, `${key}.json`), Buffer.from(key))
        }
        await run(control)
        assert.equal((await archives(control)).length, 1)
        for (const key of [keyFor(30), keyFor(29)]) {
            await writeFile(join(controlDirectory, `${key}.json`), Buffer.from(key))
        }
        const controlRun = await run(control)
        assert.deepEqual(controlRun.summary.anomalies, [], "strictly greater keys raise no flag")
        assert.equal((await archives(control)).length, 2, "and archive normally")

        // The detector: a raw snapshot at or below the archived high-water mark.
        const b = await bench("high-water")
        const directory = join(b.contextDirectory, "ses_hw")
        await mkdir(directory, { recursive: true })
        for (const key of [keyFor(60), keyFor(59)]) {
            await writeFile(join(directory, `${key}.json`), Buffer.from(key))
        }
        await run(b)
        const archived = await archives(b)
        assert.equal(archived.length, 1)
        const highWater = logPathsApi.parseArchiveName(archived[0])!.lastKey

        const backdated = `${keyFor(59)}.json`
        await writeFile(join(directory, backdated), Buffer.from("physically new, backdated name"))
        const flagged = await run(b)
        const anomaly = flagged.summary.anomalies.find((item) => item.kind === "high-water")
        assert.ok(anomaly !== undefined, "the non-monotonic key is flagged")
        assert.equal(anomaly!.sessionId, "ses_hw")
        assert.equal(anomaly!.name, backdated)
        assert.match(anomaly!.detail, new RegExp(highWater))
        // A flag RETAINS rather than deletes: never archived silently, never expired.
        assert.ok(existsSync(join(directory, backdated)), "the file is retained")
        assert.equal((await archives(b)).length, 1, "and never archived silently")
    })

    it("T-75: a future key is flagged, and the honest limit is asserted as a negative", async () => {
        const b = await bench("future-key")
        const directory = join(b.contextDirectory, "ses_future")
        await mkdir(directory, { recursive: true })

        // Control: an ordinary current-time key raises no flag.
        await writeFile(join(directory, `${keyFor(30)}.json`), Buffer.from("ordinary"))
        const control = await run(b)
        assert.deepEqual(control.summary.anomalies, [], "an ordinary key raises no flag")

        // Future-dated: later than the sweep's wall time.
        const future = `${keyFor(-5)}.json`
        await writeFile(join(directory, future), Buffer.from("later than the sweep's clock"))
        const flagged = await run(b)
        const anomaly = flagged.summary.anomalies.find((item) => item.kind === "future-key")
        assert.ok(anomaly !== undefined, "a future key is flagged")
        assert.equal(anomaly!.name, future)
        assert.ok(existsSync(join(directory, future)), "flag and RETAIN; never delete on suspicion")

        // The negative that keeps the design honest. An old-but-plausible
        // backdated key that neither overlaps the session's archived history nor
        // is future-dated MUST NOT be detected: filename, mtime and creation
        // metadata all derive from the same compromised clock, so detecting this
        // generally needs trusted external time or persisted per-file creation
        // provenance — both outside the accepted scope.
        const honest = await bench("backdating-limit")
        const honestDirectory = join(honest.contextDirectory, "ses_honest")
        await mkdir(honestDirectory, { recursive: true })
        const plausible = `${keyFor(200)}.json`
        await writeFile(
            join(honestDirectory, plausible),
            Buffer.from("written today while the clock was wrong"),
        )
        const undetected = await run(honest)
        assert.deepEqual(
            undetected.summary.anomalies,
            [],
            "an old-but-plausible backdated key is NOT detected — the design reports what it can",
        )
        assert.equal((await archives(honest)).length, 1, "it archives by the ordinary path")
    })
})

describe("CP-044 step 8 — installer, root, producer, and full-lifecycle grammar", () => {
    type Maintenance = typeof import("../lib/log-maintenance.js")

    const DAY_MS = 24 * 60 * 60 * 1000
    const NOW = new Date("2026-08-01T00:00:00.000Z")
    let iCounter = 0

    function continuousClock(lastKey: string, now: Date) {
        const start = Date.parse(`${lastKey.slice(0, 10)}T00:00:00.000Z`)
        const end = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`)
        const log: { date: string; day: number }[] = []
        for (let stamp = start; stamp <= end; stamp += DAY_MS) {
            log.push({ date: new Date(stamp).toISOString().slice(0, 10), day: log.length + 1 })
        }
        return {
            activityDay: log.length,
            lastObservedDate: log[log.length - 1].date,
            floorDay: log[0].day,
            log,
        }
    }

    interface Bench {
        maintenance: Maintenance
        root: string
        contextDirectory: string
    }

    async function bench(label: string): Promise<Bench> {
        const maintenance = await import("../lib/log-maintenance.js")
        const root = join(TEST_ROOT, `inst-${++iCounter}-${label}`)
        const contextDirectory = join(root, "context")
        await mkdir(contextDirectory, { recursive: true })
        return { maintenance, root, contextDirectory }
    }

    function keyFor(daysBefore: number, base = NOW): string {
        return logPathsApi.formatSnapshotKey(new Date(base.getTime() - daysBefore * DAY_MS))
    }

    async function run(b: Bench, options: { now?: Date } = {}) {
        const channel: string[] = []
        const summary = await b.maintenance.runMaintenanceSweep({
            logger: { info: () => {}, error: () => {} },
            logRoot: b.root,
            retention: { plainDays: 14, retainDays: 45, sweepIntervalHours: 0, sessionCapGiB: 0 },
            clock: () => options.now ?? NOW,
            channel: (line) => channel.push(line),
            scheduleHeartbeat: false,
        })
        return { summary, channel }
    }

    async function archives(b: Bench): Promise<string[]> {
        return (await readdir(b.contextDirectory))
            .filter((name) => logPathsApi.parseArchiveName(name) !== null)
            .sort()
    }

    it("T-19: an install failure is non-fatal — the sweep still succeeds, logged exactly once", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        // Occupy the install path with a FILE so its mkdir cannot succeed. This
        // is the only installArchiveReader call in the suite, so the per-process
        // memo is exercised exactly once.
        const readerDirectory = join(logPathsApi.resolveIcmLogRoot(), "archive-reader")
        await rm(readerDirectory, { recursive: true, force: true })
        await writeFile(readerDirectory, Buffer.from("not a directory"))

        const errors: { message: string; data?: unknown }[] = []
        const result = await maintenance.installArchiveReader({
            info: () => {},
            error: (message: string, data?: unknown) => errors.push({ message, data }),
        } as any)

        assert.equal(errors.length, 1, "install failure is logged exactly once")
        assert.match(errors[0].message, /archive reader install failed/)
        for (const action of Object.values(result.actions)) assert.equal(action, "failed")

        // The archives are the artifact; the reader is a convenience. A sweep
        // still succeeds.
        const b = await bench("install-failure")
        const directory = join(b.contextDirectory, "ses_install")
        await mkdir(directory, { recursive: true })
        await writeFile(join(directory, `${keyFor(30)}.json`), Buffer.from("payload"))
        const swept = await run(b)
        assert.equal(swept.summary.status, "swept")
        assert.equal(swept.summary.archived, 1)
        await rm(readerDirectory, { force: true })
    })

    it("T-43 retained: the reader files install as a pair", async () => {
        // CP-ctx-074 C-2: v1 index.ts chain assertions removed; TODO(C-18): v2 chain.
        const maintenance = await import("../lib/log-maintenance.js")
        const target = join(TEST_ROOT, `inst-${++iCounter}-reader-pair`)
        const actions = await maintenance.syncArchiveReaderFiles(target)
        assert.deepEqual(Object.keys(actions).sort(), ["README.md", "read-archive.mjs"])
        for (const action of Object.values(actions)) assert.equal(action, "installed")
    })

    it("T-56: both Logger and the sweeper resolve the identical root", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        const resolved = logPathsApi.resolveIcmLogRoot()

        // The sweeper, given no explicit root, resolves through the same C-22
        // authority a recursive deleter must not diverge from.
        const summary = await maintenance.runMaintenanceSweep({
            logger: { info: () => {}, error: () => {} },
            retention: { plainDays: 14, retainDays: 45, sweepIntervalHours: 0, sessionCapGiB: 0 },
            clock: () => NOW,
            channel: () => {},
            scheduleHeartbeat: false,
        })
        assert.equal(summary.status, "swept")
        assert.ok(
            existsSync(maintenance.sweepStatePath(resolved)),
            "the sweeper wrote its durable state at the resolved root",
        )

        // The Logger side resolves the same path, and resolution is stable.
        assert.equal(logPathsApi.resolveIcmLogRoot(), resolved)
        const logger = new loggerApi.Logger(true)
        assert.ok(
            realpathSync.native(resolved).length > 0,
            "the root exists and is canonical before either consumer uses it",
        )
        logger.info("T-56 probe")
        await loggerApi.flushLogs()
        assert.ok(existsSync(join(resolved, "daily")), "and the Logger writes beneath it")
    })

    it("T-57 positive: a producer-created final has no live writer, so detach is sound", async () => {
        const b = await bench("open-handle")
        const sessionId = "ses_handle"
        const directory = join(b.contextDirectory, sessionId)
        await mkdir(directory, { recursive: true })
        await writeFile(join(directory, `${keyFor(30)}.json`), Buffer.from("already published"))

        // While the `.part` handle is open, the sweeper must not select it.
        const key = keyFor(29)
        const partPath = join(directory, `${key}.${randomUUID()}.part`)
        const handle = await open(partPath, "w")
        await handle.write(Buffer.from("COMPLETE BYTES WRITTEN THROUGH THE OPEN HANDLE"))

        const whileOpen = await b.maintenance.scanSnapshotSession({
            logRoot: b.root,
            sessionId,
            plainDays: 14,
            sessionCapGiB: 0,
            now: NOW,
        })
        assert.equal(
            whileOpen.entries.some((entry) => entry.name.endsWith(".part")),
            false,
            "no temporary form is ever selected",
        )
        assert.equal(whileOpen.entries.length, 1)

        // Close, then publish by link — never rename. No final handle is ever
        // manually opened: the property under test is that a producer-created
        // final has no producer-owned live writer.
        await handle.close()
        await link(partPath, join(directory, `${key}.json`))
        await unlink(partPath)

        await run(b)
        const produced = await archives(b)
        assert.equal(produced.length, 1)
        const frames = new Map<string, Buffer>()
        for await (const frame of b.maintenance.decodeSnapshotArchive(
            join(b.contextDirectory, produced[0]),
        )) {
            frames.set(frame.name, frame.content)
        }
        assert.equal(
            frames.get(`${key}.json`)?.toString(),
            "COMPLETE BYTES WRITTEN THROUGH THE OPEN HANDLE",
            "the archive holds the complete bytes",
        )
    })

    it("T-59 archives-normally: the snapshot surviving an EEXIST skip archives normally", async () => {
        const b = await bench("eexist-skip")
        const sessionId = "ses_skip"
        const directory = join(b.contextDirectory, sessionId)
        await mkdir(directory, { recursive: true })

        // Two producers at an identical injected millisecond, each writing and
        // closing its own `.part`.
        const key = keyFor(30)
        const finalPath = join(directory, `${key}.json`)
        const firstPart = join(directory, `${key}.${randomUUID()}.part`)
        const secondPart = join(directory, `${key}.${randomUUID()}.part`)
        await writeFile(firstPart, Buffer.from("FIRST PUBLISHED"))
        await writeFile(secondPart, Buffer.from("SECOND, MUST SKIP"))
        await link(firstPart, finalPath)
        await unlink(firstPart)

        // The second publication takes the EEXIST skip: it unlinks its own temp,
        // reports once, and writes no final. Skipping is strictly safer than
        // overwriting, which is what today's producer would have done.
        await assert.rejects(() => link(secondPart, finalPath), (error: any) => error.code === "EEXIST")
        await unlink(secondPart)

        assert.equal(await readFile(finalPath, "utf8"), "FIRST PUBLISHED", "the first survives")
        assert.equal(
            (await readdir(directory)).filter((name) => name.endsWith(".part")).length,
            0,
            "and the skip leaves no .part behind",
        )

        await run(b)
        const produced = await archives(b)
        assert.equal(produced.length, 1, "the surviving snapshot then archives normally")
        const frames = new Map<string, Buffer>()
        for await (const frame of b.maintenance.decodeSnapshotArchive(
            join(b.contextDirectory, produced[0]),
        )) {
            frames.set(frame.name, frame.content)
        }
        assert.equal(frames.get(`${key}.json`)?.toString(), "FIRST PUBLISHED")
    })

    it("T-60: the single form is selected, archived, and expired across the whole lifecycle", async () => {
        const b = await bench("grammar-lifecycle")
        const sessionId = "ses_grammar"
        const directory = join(b.contextDirectory, sessionId)
        await mkdir(directory, { recursive: true })

        // Same-day and same-second neighbours that must sort chronologically
        // under plain lexical comparison of the fixed-width 24-character stem.
        const base = Date.parse("2026-06-10T08:15:30.000Z")
        const keys = [
            logPathsApi.formatSnapshotKey(new Date(base)),
            logPathsApi.formatSnapshotKey(new Date(base + 1)),
            logPathsApi.formatSnapshotKey(new Date(base + 999)),
            logPathsApi.formatSnapshotKey(new Date(base + 3600_000)),
        ]
        for (const key of keys) await writeFile(join(directory, `${key}.json`), Buffer.from(key))

        // Malformed stems, wrong-width stems, and every temporary form must be
        // excluded from selection.
        const rejected = [
            "2026-06-10T08-15-30-0Z.json",
            "2026-06-10T08-15-30-000.json",
            "not-a-timestamp.json",
            `${keys[0]}.json.bak`,
            `${keys[0]}.${randomUUID()}.part`,
        ]
        for (const name of rejected) await writeFile(join(directory, name), Buffer.from("reject"))

        const scan = await b.maintenance.scanSnapshotSession({
            logRoot: b.root,
            sessionId,
            plainDays: 14,
            sessionCapGiB: 0,
            now: NOW,
        })
        assert.deepEqual(
            scan.entries.map((entry) => entry.name),
            keys.map((key) => `${key}.json`),
            "selection accepts exactly the single form, in plain lexical order",
        )

        await run(b)
        const produced = await archives(b)
        assert.equal(produced.length, 1)
        const bounds = logPathsApi.parseArchiveName(produced[0])!
        assert.equal(bounds.firstKey, keys[0])
        assert.equal(bounds.lastKey, keys[keys.length - 1])
        const frameNames: string[] = []
        for await (const frame of b.maintenance.decodeSnapshotArchive(
            join(b.contextDirectory, produced[0]),
        )) {
            frameNames.push(frame.name)
        }
        assert.deepEqual(frameNames, keys.map((key) => `${key}.json`), "frames keep that order")
        for (const name of rejected) {
            assert.ok(existsSync(join(directory, name)), `${name} was never selected or removed`)
        }

        // ...and expired, on the generation's own <lastKey>.
        const past = new Date(logPathsApi.snapshotKeyToInstantMs(keys[3]) + 46 * DAY_MS)
        await writeFile(
            b.maintenance.sweepStatePath(b.root),
            JSON.stringify({ activity: continuousClock(keys[3], past) }, null, 2),
            "utf8",
        )
        const expiry = await run(b, { now: past })
        assert.equal(expiry.summary.expired, 1)
        assert.deepEqual(await archives(b), [])
    })
})

describe("CP-044 step 8 — extraction confinement and the header index", () => {
    const DAY_MS = 24 * 60 * 60 * 1000
    const NOW = new Date("2026-08-01T00:00:00.000Z")
    let xCounter = 0

    const sha = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex")

    function manifestDigest(files: { name: string; bytes: number; sha256: string }[]): string {
        const hash = createHash("sha256")
        for (const file of files) hash.update(`${file.name}\t${file.bytes}\t${file.sha256}\n`, "utf8")
        return hash.digest("hex")
    }

    /**
     * Build a container by hand so the payload can carry a frame name the header
     * does not. The header index is validated on read, so a hostile name must be
     * planted in the payload to reach the frame parser at all.
     */
    async function craftArchive(
        path: string,
        sessionId: string,
        headerNames: readonly string[],
        payloadFrames: readonly { name: string; content: Buffer }[],
    ): Promise<void> {
        const types = await import("../lib/log-maintenance/types.js")
        const files = headerNames.map((name) => {
            const content = Buffer.from(`body ${name}`)
            return { name, bytes: content.length, sha256: sha(content) }
        })
        const header = {
            sessionId,
            count: files.length,
            firstKey: logPathsApi.parseSnapshotName(files[0].name),
            lastKey: logPathsApi.parseSnapshotName(files[files.length - 1].name),
            rawBytes: files.reduce((total, file) => total + file.bytes, 0),
            manifestSha256: manifestDigest(files),
            files,
        }
        const headerBytes = Buffer.from(JSON.stringify(header), "utf8")
        const prefix = Buffer.alloc(types.CONTAINER_PREFIX_BYTES)
        prefix.write(types.ARCHIVE_MAGIC, 0, "latin1")
        prefix.writeUInt8(types.ARCHIVE_VERSION, 4)
        prefix.writeUInt32BE(headerBytes.length, 5)

        const parts: Buffer[] = []
        for (const frame of payloadFrames) {
            parts.push(
                Buffer.from(
                    `\n===ICM-SNAPSHOT ${frame.name} ${frame.content.length} ${sha(frame.content)}===\n`,
                    "latin1",
                ),
            )
            parts.push(frame.content)
        }
        const payload = brotliCompressSync(Buffer.concat(parts))
        await writeFile(path, Buffer.concat([prefix, headerBytes, types.PAYLOAD_MARKER, payload]))
    }

    it("T-45: hostile frame names are refused and extraction stays inside outDir", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        const root = join(TEST_ROOT, `extract-${++xCounter}`)
        await mkdir(root, { recursive: true })
        const good = "2026-06-01T00-00-00-000Z.json"
        const alsoGood = "2026-06-01T01-00-00-000Z.json"

        const hostile: { label: string; frames: { name: string; content: Buffer }[] }[] = [
            {
                label: "parent traversal",
                frames: [{ name: "..\\outside", content: Buffer.from("escape") }],
            },
            {
                label: "posix traversal",
                frames: [{ name: "../outside", content: Buffer.from("escape") }],
            },
            {
                label: "absolute path",
                frames: [{ name: "C:\\evil.json", content: Buffer.from("escape") }],
            },
            {
                label: "duplicate frame names",
                frames: [
                    { name: good, content: Buffer.from(`body ${good}`) },
                    { name: good, content: Buffer.from("second copy") },
                ],
            },
        ]

        for (const testCase of hostile) {
            const path = join(root, `crafted-${testCase.label.replace(/\W+/g, "-")}.icmsnap`)
            await craftArchive(path, "ses_craft", [good, alsoGood], testCase.frames)
            await assert.rejects(
                async () => {
                    for await (const _frame of maintenance.decodeSnapshotArchive(path)) {
                        // Draining is the point: the parser must refuse.
                    }
                },
                (error: unknown) =>
                    error instanceof maintenance.SnapshotArchiveError &&
                    /not an accepted snapshot|Duplicate frame name|Malformed frame/.test(
                        (error as Error).message,
                    ),
                `${testCase.label} is refused`,
            )
        }

        // Every extracted path resolves inside outDir for a legitimate archive.
        const readerDirectory = join(root, "reader")
        await maintenance.syncArchiveReaderFiles(readerDirectory)
        const contextDirectory = join(root, "context")
        const sessionId = "ses_extract"
        await mkdir(join(contextDirectory, sessionId), { recursive: true })
        const staging = await maintenance.createGenerationStagingDirectory(root, sessionId)
        for (const name of [good, alsoGood]) {
            await writeFile(join(staging, name), Buffer.from(`body ${name}`))
        }
        const published = await maintenance.archiveDetachedGeneration({
            logRoot: root,
            contextDirectory,
            stagingDirectory: staging,
            sessionId,
            logger: { info: () => {}, error: () => {} },
        })
        if (published.status === "failed") assert.fail(published.error)

        const outDir = join(root, "out")
        const extract = spawnSync(
            process.execPath,
            [join(readerDirectory, "read-archive.mjs"), "extract", published.finalPath, outDir],
            { encoding: "utf8" },
        )
        assert.equal(extract.status, 0, `${extract.stdout ?? ""}${extract.stderr ?? ""}`)
        const extracted = await readdir(outDir, { recursive: true, withFileTypes: true })
        for (const entry of extracted) {
            if (!entry.isFile()) continue
            const resolved = realpathSync.native(join(entry.parentPath ?? outDir, entry.name))
            assert.ok(
                resolved.toLowerCase().startsWith(realpathSync.native(outDir).toLowerCase()),
                `${resolved} resolves inside outDir`,
            )
        }

        // lstat-based refusal of a symlink encountered in the sweep input.
        try {
            const linkName = "2026-06-01T02-00-00-000Z.json"
            await symlink(published.finalPath, join(contextDirectory, sessionId, linkName))
            await assert.rejects(
                () =>
                    maintenance.scanSnapshotSession({
                        logRoot: root,
                        sessionId,
                        plainDays: 14,
                        sessionCapGiB: 0,
                        now: NOW,
                    }),
                /non-regular snapshot entry|linked|reparse/,
                "a symlink in the sweep input is refused via lstat",
            )
        } catch (error) {
            assert.equal((error as NodeJS.ErrnoException).code, "EPERM")
        }
    })

    it("T-18: cross-archive search reports only matches and never decompresses an excluded archive", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        const root = join(TEST_ROOT, `search-${++xCounter}`)
        const contextDirectory = join(root, "context")
        await mkdir(contextDirectory, { recursive: true })
        const readerDirectory = join(root, "reader")
        await maintenance.syncArchiveReaderFiles(readerDirectory)

        async function publish(sessionId: string, month: string, body: string) {
            await mkdir(join(contextDirectory, sessionId), { recursive: true })
            const staging = await maintenance.createGenerationStagingDirectory(root, sessionId)
            for (const hour of ["00", "01"]) {
                await writeFile(
                    join(staging, `2026-${month}-05T${hour}-00-00-000Z.json`),
                    Buffer.from(body),
                )
            }
            const result = await maintenance.archiveDetachedGeneration({
                logRoot: root,
                contextDirectory,
                stagingDirectory: staging,
                sessionId,
                logger: { info: () => {}, error: () => {} },
            })
            if (result.status === "failed") assert.fail(result.error)
            return result
        }

        const june = await publish("ses_june", "06", '{"note":"NEEDLE in june"}')
        await publish("ses_july", "07", '{"note":"NEEDLE in july"}')
        await publish("ses_aug", "08", '{"note":"nothing here"}')

        const readerPath = join(readerDirectory, "read-archive.mjs")
        const search = (args: string[]) =>
            spawnSync(process.execPath, [readerPath, "search", ...args], { encoding: "utf8" })

        const all = search(["NEEDLE", "--root", contextDirectory])
        assert.equal(all.status, 0, `${all.stdout}${all.stderr}`)
        assert.match(all.stdout, /ses_june/)
        assert.match(all.stdout, /ses_july/)
        assert.equal(/ses_aug/.test(all.stdout), false, "only the two matching sessions report")

        // Corrupt June's PAYLOAD while leaving its header index intact. If the
        // reader decompressed an out-of-range archive, this would fail — which is
        // the header index's entire justification.
        const { payloadOffset } = await maintenance.readArchiveHeaderIndex(june.finalPath)
        const bytes = await readFile(june.finalPath)
        bytes.fill(0xff, payloadOffset)
        await unlink(june.finalPath)
        await unlink(june.recoveryPath)
        await writeFile(june.finalPath, bytes)

        // The corruption is genuine.
        await assert.rejects(async () => {
            for await (const _frame of maintenance.decodeSnapshotArchive(june.finalPath)) {
                // drain
            }
        }, "June's payload no longer decompresses")

        const ranged = search(["NEEDLE", "--since", "2026-07-01", "--root", contextDirectory])
        assert.equal(
            ranged.status,
            0,
            `the excluded archive's payload was never decompressed: ${ranged.stdout}${ranged.stderr}`,
        )
        assert.match(ranged.stdout, /ses_july/)
        assert.equal(/ses_june/.test(ranged.stdout), false, "June is excluded by its header bounds")
    })
})

describe("CP-044 step 8 — cross-process mechanism (real O_EXCL, real handles, real death)", () => {
    type Maintenance = typeof import("../lib/log-maintenance.js")

    const MINUTE_MS = 60 * 1000
    let xpCounter = 0
    let childScript = ""

    // Determinism comes from parent-controlled IPC barriers, not sleeps or
    // scheduler luck: children block on a barrier message and the parent
    // releases them in the exact order under test.
    before(async () => {
        const moduleUrl = new URL("../lib/log-maintenance.ts", import.meta.url).href
        childScript = join(TEST_ROOT, "sweep-lock-child.mts")
        await writeFile(
            childScript,
            [
                `import { acquireSweepLock } from ${JSON.stringify(moduleUrl)}`,
                `const logRoot = process.argv[2]`,
                `let held: any = null`,
                `process.on("message", async (raw: any) => {`,
                `    if (raw?.go) {`,
                `        const result = await acquireSweepLock({`,
                `            logRoot,`,
                `            sweepIntervalHours: 0,`,
                `            clock: () => new Date(),`,
                `            scheduleHeartbeat: false,`,
                `        })`,
                `        held = result.status === "acquired" ? result.lock : null`,
                `        process.send?.({ acquired: held !== null })`,
                `    } else if (raw?.release) {`,
                `        if (held) await held.release()`,
                `        held = null`,
                `        process.send?.({ released: true })`,
                `    } else if (raw?.exit) {`,
                `        process.exit(0)`,
                `    }`,
                `})`,
                `process.send?.({ ready: true })`,
                ``,
            ].join("\n"),
            "utf8",
        )
    })

    async function childRoot(label: string): Promise<{ maintenance: Maintenance; root: string }> {
        const maintenance = await import("../lib/log-maintenance.js")
        const root = join(TEST_ROOT, `xproc-${++xpCounter}-${label}`)
        await mkdir(join(root, "context"), { recursive: true })
        return { maintenance, root }
    }

    function spawnChild(root: string) {
        return fork(childScript, [root], { execArgv: ["--import", "tsx"] })
    }

    function waitFor(child: ReturnType<typeof fork>, key: string, timeoutMs = 30_000): Promise<any> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new Error(`timed out waiting for "${key}" from pid ${child.pid}`)),
                timeoutMs,
            )
            const onMessage = (message: any) => {
                if (message !== null && typeof message === "object" && key in message) {
                    clearTimeout(timer)
                    child.off("message", onMessage)
                    resolve(message)
                }
            }
            child.on("message", onMessage)
        })
    }

    it("T-39: real O_EXCL admits exactly one of two children released together", async () => {
        const { maintenance, root } = await childRoot("o-excl")
        const first = spawnChild(root)
        const second = spawnChild(root)
        try {
            await Promise.all([waitFor(first, "ready"), waitFor(second, "ready")])

            // Release both on the barrier, then collect both outcomes.
            const outcomes = Promise.all([
                waitFor(first, "acquired"),
                waitFor(second, "acquired"),
            ])
            first.send({ go: true })
            second.send({ go: true })
            const [a, b] = await outcomes
            assert.equal(
                [a.acquired, b.acquired].filter(Boolean).length,
                1,
                "exactly one child acquires through a real create-exclusive syscall",
            )
            assert.ok(existsSync(maintenance.sweepLockPath(root)))

            // The loser retries after the winner releases.
            const winner = a.acquired ? first : second
            const loser = a.acquired ? second : first
            const released = waitFor(winner, "released")
            winner.send({ release: true })
            await released
            assert.equal(existsSync(maintenance.sweepLockPath(root)), false)

            const retry = waitFor(loser, "acquired")
            loser.send({ go: true })
            assert.equal((await retry).acquired, true, "the loser then acquires")
            const loserReleased = waitFor(loser, "released")
            loser.send({ release: true })
            await loserReleased
        } finally {
            first.kill("SIGKILL")
            second.kill("SIGKILL")
        }
    })

    it("T-40: a killed owner, a stale takeover, and the residual that costs only work", async () => {
        const { maintenance, root } = await childRoot("aba")
        const lockPath = maintenance.sweepLockPath(root)

        // Child A acquires and is SIGKILLed without releasing. Real process
        // death, so the OS - not our code - drops its handle.
        const doomed = spawnChild(root)
        await waitFor(doomed, "ready")
        const acquired = waitFor(doomed, "acquired")
        doomed.send({ go: true })
        assert.equal((await acquired).acquired, true)
        const owner = JSON.parse(await readFile(lockPath, "utf8"))
        assert.equal(owner.pid, doomed.pid)
        const exited = new Promise((resolve) => doomed.on("exit", resolve))
        doomed.kill("SIGKILL")
        await exited
        assert.ok(existsSync(lockPath), "the lock survives its killed owner")

        // Aged past stale via an injected clock, the successor takes over and
        // names the prior owner. This is an economy-only stale-lease decision,
        // not proof that the owner is dead.
        const later = new Date(Date.now() + 20 * MINUTE_MS)
        const takeovers: { pid: number; host: string }[] = []
        const successor = await maintenance.acquireSweepLock({
            logRoot: root,
            sweepIntervalHours: 0,
            clock: () => later,
            scheduleHeartbeat: false,
            onTakeover: (prior) => takeovers.push(prior),
        })
        assert.equal(successor.status, "acquired")
        if (successor.status !== "acquired") assert.fail("stale takeover must succeed")
        assert.equal(takeovers.length, 1)
        assert.equal(takeovers[0].pid, doomed.pid)

        // A third arrival sees a fresh heartbeat and is refused.
        const third = await maintenance.acquireSweepLock({
            logRoot: root,
            sweepIntervalHours: 0,
            clock: () => later,
            scheduleHeartbeat: false,
        })
        assert.equal(third.status, "not-acquired")
        await successor.lock.release()
    })

    it("T-40: the handle-bound heartbeat and the unconditional release, stated honestly", async () => {
        const { maintenance, root } = await childRoot("resumption")
        const lockPath = maintenance.sweepLockPath(root)
        const t0 = new Date(Date.now())

        const old = await maintenance.acquireSweepLock({
            logRoot: root,
            sweepIntervalHours: 0,
            clock: () => t0,
            scheduleHeartbeat: false,
        })
        assert.equal(old.status, "acquired")
        if (old.status !== "acquired") assert.fail("the first acquisition must succeed")

        const t1 = new Date(t0.getTime() + 20 * MINUTE_MS)
        const successor = await maintenance.acquireSweepLock({
            logRoot: root,
            sweepIntervalHours: 0,
            clock: () => t1,
            scheduleHeartbeat: false,
        })
        assert.equal(successor.status, "acquired")
        if (successor.status !== "acquired") assert.fail("takeover must succeed")

        // Heartbeat writes go through the handle returned by the original `wx`,
        // never by re-opening the pathname: a taken-over owner writes only into
        // its own orphaned inode, invisible to the successor.
        const successorBytes = await readFile(lockPath)
        await old.lock.beat("archiving")
        assert.deepEqual(
            await readFile(lockPath),
            successorBytes,
            "the resumed owner cannot overwrite the successor's record",
        )

        // The honest residual: release unlinks unconditionally, so a resumed
        // stale owner CAN delete a successor's lock. That costs duplicated
        // compression and a lost link race - never data, because deletion is
        // licensed by a verified archive rather than by ownership.
        await old.lock.release()
        assert.equal(existsSync(lockPath), false, "a resumed stale owner unlinks the successor's")
        await successor.lock.release()
    })

    it("T-40: two sweepers racing one directory produce disjoint generations", async () => {
        const { maintenance, root } = await childRoot("disjoint")
        const sessionId = "ses_race"
        const directory = join(root, "context", sessionId)
        await mkdir(directory, { recursive: true })
        const keys = [
            "2026-06-01T00-00-00-000Z",
            "2026-06-01T01-00-00-000Z",
            "2026-06-01T02-00-00-000Z",
            "2026-06-01T03-00-00-000Z",
        ]
        for (const key of keys) await writeFile(join(directory, `${key}.json`), Buffer.from(key))

        const scanOptions = {
            logRoot: root,
            sessionId,
            plainDays: 1,
            sessionCapGiB: 0,
            now: new Date("2026-08-01T00:00:00.000Z"),
        }
        // Both sweepers freeze the SAME candidate list (D-16).
        const shared = await maintenance.scanSnapshotSession(scanOptions)
        const selectionA = maintenance.selectSnapshotGeneration(shared)!
        const selectionB = maintenance.selectSnapshotGeneration(shared)!
        assert.equal(selectionA.candidates.length, 4)
        assert.equal(selectionB.candidates.length, 4)

        // A's renames succeed for the first two, then A is interrupted.
        const stagingA = await maintenance.createGenerationStagingDirectory(root, sessionId)
        await assert.rejects(() =>
            maintenance.detachFrozenSelection(selectionA, stagingA, {
                afterIdentityCheck: async (_candidate, index) => {
                    if (index === 2) throw new Error("A is interrupted mid-loop")
                },
            }),
        )
        assert.deepEqual((await readdir(stagingA)).sort(), [`${keys[0]}.json`, `${keys[1]}.json`])

        // B follows its frozen list and meets ENOENT on the first member A moved.
        const stagingB = await maintenance.createGenerationStagingDirectory(root, sessionId)
        const blocked = await maintenance.detachFrozenSelection(selectionB, stagingB)
        assert.equal(blocked.status, "recompute-required")
        assert.equal(blocked.reason, "source-vanished")
        assert.equal(blocked.failedName, `${keys[0]}.json`)
        assert.deepEqual(blocked.detached, [], "B stops rather than skipping the hole")

        // B recomputes against what remains and detaches into its OWN staging.
        const rescan = await maintenance.scanSnapshotSession(scanOptions)
        const recomputed = maintenance.selectSnapshotGeneration(rescan)!
        const detachedB = await maintenance.detachFrozenSelection(recomputed, stagingB)
        assert.equal(detachedB.status, "detached")
        assert.deepEqual((await readdir(stagingB)).sort(), [`${keys[2]}.json`, `${keys[3]}.json`])

        // No object exists in both places, and the two generations share no member.
        const membersA = new Set(await readdir(stagingA))
        for (const name of await readdir(stagingB)) {
            assert.equal(membersA.has(name), false, `${name} is in exactly one generation`)
        }

        // They archive under distinct names, and every snapshot survives.
        const publish = async (staging: string) => {
            const result = await maintenance.archiveDetachedGeneration({
                logRoot: root,
                contextDirectory: join(root, "context"),
                stagingDirectory: staging,
                sessionId,
                logger: { info: () => {}, error: () => {} },
            })
            if (result.status === "failed") assert.fail(result.error)
            return result
        }
        const publishedA = await publish(stagingA)
        const publishedB = await publish(stagingB)
        assert.notEqual(publishedA.archiveName, publishedB.archiveName, "distinct names")

        const recovered = new Set<string>()
        for (const published of [publishedA, publishedB]) {
            for await (const frame of maintenance.decodeSnapshotArchive(published.finalPath)) {
                recovered.add(frame.name)
            }
        }
        assert.deepEqual(
            [...recovered].sort(),
            keys.map((key) => `${key}.json`).sort(),
            "no snapshot is lost even though both sweepers proceeded",
        )
    })

    it("T-40: a malformed lock is governed by the 60-second grace, failing closed", async () => {
        const { maintenance, root } = await childRoot("malformed")
        const lockPath = maintenance.sweepLockPath(root)
        // The crash between `wx` and the owner-record write: no parseable owner
        // and no heartbeatAt.
        await writeFile(lockPath, "")
        const plantedAt = (await stat(lockPath)).mtimeMs

        const early = await maintenance.acquireSweepLock({
            logRoot: root,
            sweepIntervalHours: 0,
            clock: () => new Date(plantedAt + 30_000),
            scheduleHeartbeat: false,
        })
        assert.equal(early.status, "not-acquired")
        if (early.status !== "not-acquired") assert.fail("below the grace the sweeper declines")
        assert.equal(early.reason, "malformed-within-grace", "fail closed, not fail open")
        assert.ok(existsSync(lockPath), "and the malformed lock is left alone")

        const late = await maintenance.acquireSweepLock({
            logRoot: root,
            sweepIntervalHours: 0,
            clock: () => new Date(plantedAt + 90_000),
            scheduleHeartbeat: false,
        })
        assert.equal(late.status, "acquired", "past the grace it is treated as abandoned")
        if (late.status === "acquired") await late.lock.release()
    })
})

describe("CP-044 step 8 — the partition is total and disjoint by construction", () => {
    it("§5.3.7: every artifact tuple yields exactly one row, and every §5.3.1 state maps as documented", async () => {
        const maintenance = await import("../lib/log-maintenance.js")
        const generation = "ses_map.2026-06-01T00-00-00-000Z__2026-06-01T02-00-00-000Z"

        function artifacts(spec: {
            malformed?: boolean
            final?: boolean
            copy?: boolean
            temp?: boolean
            originals?: boolean
        }) {
            return {
                generation,
                sessionId: "ses_map",
                firstKey: "2026-06-01T00-00-00-000Z",
                lastKey: "2026-06-01T02-00-00-000Z",
                finalPath: spec.final === true ? "/final.icmsnap" : null,
                recoveryPath: spec.copy === true ? "/gen.verified" : null,
                stagingDirectory: "/staging/ses_map.uuid",
                survivingOriginals: spec.originals === true ? ["2026-06-01T00-00-00-000Z.json"] : [],
                tempNames: spec.temp === true ? ["gen.1.rand.tmp"] : [],
                malformedReason: spec.malformed === true ? "unclassifiable" : null,
            }
        }

        // Totality: all 32 combinations of the five independent axes resolve to a
        // single row in 1..8. The classifier is a rank-ordered exhaustive switch,
        // so disjointness holds by construction rather than by inspection — the
        // property Revision 12 proved of its table while the defect survived,
        // because the ambiguity was in the STATE LIST, not the table.
        const seen = new Set<number>()
        for (let mask = 0; mask < 32; mask += 1) {
            const row = maintenance.classifyGeneration(
                artifacts({
                    malformed: (mask & 1) !== 0,
                    final: (mask & 2) !== 0,
                    copy: (mask & 4) !== 0,
                    temp: (mask & 8) !== 0,
                    originals: (mask & 16) !== 0,
                }) as any,
            )
            assert.ok(Number.isInteger(row) && row >= 1 && row <= 8, `mask ${mask} -> row ${row}`)
            seen.add(row)
        }
        assert.deepEqual([...seen].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8], "every row is reachable")

        // §5.3.7's own state -> row mapping, encoded so a future edit that drifts
        // from it fails here rather than in production.
        const mapping: [string, Parameters<typeof artifacts>[0], number][] = [
            ["DETACHED", { originals: true }, 6],
            ["FROZEN", { originals: true }, 6],
            ["STAGED", { originals: true, temp: true }, 4],
            ["VERIFIED", { originals: true, copy: true }, 3],
            ["VERIFIED + crash before temp unlink", { originals: true, temp: true, copy: true }, 3],
            ["PUBLISHED", { originals: true, copy: true, final: true }, 1],
            ["partial REAP", { originals: true, copy: true, final: true }, 1],
            ["PUBLISHED + surviving temp", { originals: true, temp: true, copy: true, final: true }, 1],
            ["ARCHIVED", { copy: true, final: true }, 2],
            ["REAP complete, final entry lost", { copy: true }, 3],
            ["mid-EXPIRY", { final: true }, 2],
            ["empty staging directory", {}, 7],
            ["temp without originals (unmodelled)", { temp: true }, 5],
            ["malformed staging entry", { malformed: true, originals: true }, 8],
        ]
        for (const [state, spec, expected] of mapping) {
            assert.equal(
                maintenance.classifyGeneration(artifacts(spec) as any),
                expected,
                `${state} maps to row ${expected}`,
            )
        }
    })
})
