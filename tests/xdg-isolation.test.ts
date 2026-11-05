import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { homedir, tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import { getSessionFilePath } from "../lib/state/persistence.js"

// Captured when this module is evaluated, i.e. after the preload: a fixture helper that reads
// `tmpdir()` once at import must still land in the process's own folder.
const TMP_AT_IMPORT = tmpdir()
const PRELOAD_URL = pathToFileURL(
    join(dirname(fileURLToPath(import.meta.url)), "xdg-isolate.mjs"),
).href
const TEMP_ROOT_NAME = process.platform === "win32" ? "icm-test" : `icm-test-${process.getuid!()}`

/**
 * THE GUARD FOR THE RUNNER PRELOAD (`tests/xdg-isolate.mjs`).
 *
 * This file deliberately does NOT set its own XDG homes — that is what makes it discriminate.
 * Every other suite either sets its own (five do) or silently inherits the operator's real one, so
 * neither class can tell you whether the preload is wired. This one can: run without
 * `--import ./tests/xdg-isolate.mjs` and it fails, naming the command to use.
 *
 * The failure it prevents is silent by nature — an unisolated run writes v6-stamped sidecars into a
 * deployed v3 corpus and reports a clean suite. A loud failure here is strictly better than that.
 */

/**
 * The real deployed plugin root, resolved by production's own rule (`storageBase()`).
 *
 * The `??` chain is load-bearing and was written the wrong way round first. Using only
 * `ICM_TEST_XDG_ORIGINAL` looks right — it is the value the preload stashed — but that variable is
 * ABSENT in exactly the case this file exists to catch. `join("", …)` then yields the RELATIVE
 * `opencode\storage\plugin`, which no absolute path starts with, so the corpus assertion below
 * passed while persistence was resolving straight into the live corpus. Measured: the negative
 * control failed on the `tmpdir` line instead, which is the assertion that was not designed for
 * the job. Falling through to `XDG_DATA_HOME` keeps this root absolute and correct in BOTH cases —
 * the stash when the preload ran, the inherited value when it did not.
 */
const DEPLOYED_BASE =
    process.env.ICM_TEST_XDG_ORIGINAL ??
    process.env.XDG_DATA_HOME ??
    join(homedir(), ".local", "share")
const DEPLOYED_PLUGIN_ROOT = join(DEPLOYED_BASE, "opencode", "storage", "plugin")

describe("test-process storage isolation (runner preload)", () => {
    it("the preload ran in this child process", () => {
        assert.equal(
            process.env.ICM_TEST_XDG_ISOLATED,
            "1",
            "Runner preload absent. Run the suite as `npm test`, or a single file as " +
                "`npm run test:file -- tests/<name>.test.ts`. A bare " +
                "`node --import tsx --test …` invocation is stale: it writes ICM sidecars into the " +
                "operator's live deployed corpus.",
        )
    })

    it("S-1: all four XDG homes and TEMP resolve inside the preload's owned run folder", () => {
        const own = resolve(TMP_AT_IMPORT)
        assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1", "the preload must have run")
        assert.match(basename(own), new RegExp(`^${process.pid}(-\\d+)?$`))
        for (const name of [
            "XDG_DATA_HOME",
            "XDG_CONFIG_HOME",
            "XDG_STATE_HOME",
            "XDG_CACHE_HOME",
            "TEMP",
        ]) {
            const value = process.env[name]
            assert.ok(value && isAbsolute(value), `${name} must be an absolute path`)
            const offset = relative(own, resolve(value))
            assert.ok(
                !isAbsolute(offset) && offset !== ".." && !offset.startsWith(`..${sep}`),
                `${name} resolves outside the preload's owned run folder: ${value}`,
            )
        }
    })

    it("the production resolver would not write into the deployed corpus", () => {
        // Assert through `getSessionFilePath` rather than through the env var: the env var is what
        // was set, this is what persistence would actually DO with it, which is the property that
        // protects the corpus.
        const resolved = getSessionFilePath("ses_isolation_guard")
        // Absolute, not merely non-empty: a relative comparison root is what silently disarmed the
        // assertion below. Nothing absolute can start with a relative prefix.
        assert.ok(
            isAbsolute(DEPLOYED_PLUGIN_ROOT),
            `comparison root must be absolute, got ${DEPLOYED_PLUGIN_ROOT}`,
        )
        assert.ok(
            !resolved.startsWith(DEPLOYED_PLUGIN_ROOT),
            `persistence resolved ${resolved}, which is inside the deployed corpus ${DEPLOYED_PLUGIN_ROOT}`,
        )
        assert.ok(
            resolved.startsWith(tmpdir()),
            `persistence resolved ${resolved}, expected a path under ${tmpdir()}`,
        )
    })

    it("the diversion is real — the inherited base and the isolated base differ", () => {
        // Two-sided: catches a preload that "isolates" to the value it was already given, which
        // would satisfy the marker assertion above while protecting nothing.
        assert.notEqual(process.env.XDG_DATA_HOME, process.env.ICM_TEST_XDG_ORIGINAL)
    })
})

interface PreloadedReport {
    own: string
    captured?: string
    fixture?: string
    made?: boolean
    ownMode?: number
}

/**
 * Run a script in a fresh process under the real preload. With a `sandbox`, that is its inherited
 * temp root and `ICM_TEST_TMP_ORIGINAL` is removed, so the process is top-level exactly as a
 * test-file process is in the real root — it sweeps sandbox's per-user root, never the real one.
 * Without one it inherits this process's variables and nests, as a process a test spawns does.
 */
function runPreloaded(
    sandbox: string | null,
    script: string,
    extraEnv: NodeJS.ProcessEnv = {},
): PreloadedReport {
    // Verify ordinary cleanup even when this enclosing evidence run retains its own roots.
    const env: NodeJS.ProcessEnv = { ...process.env, ICM_TEST_RETAIN_ROOTS: "0", ...extraEnv }
    if (sandbox !== null) {
        Object.assign(env, { TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox })
        delete env.ICM_TEST_TMP_ORIGINAL
    }
    const result = spawnSync(
        process.execPath,
        ["--import", PRELOAD_URL, "--input-type=module", "-e", script],
        { encoding: "utf8", env },
    )
    assert.equal(result.status, 0, `preloaded process failed: ${result.stderr}`)
    return JSON.parse(result.stdout.trim().split("\n").pop() ?? "") as PreloadedReport
}

function processIsGone(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return false
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH"
    }
}

/** A PID the OS currently reports as gone — the sweep's own test — retried in case of reuse. */
function exitedPid(): number {
    for (let attempt = 0; attempt < 5; attempt++) {
        const out = spawnSync(
            process.execPath,
            ["-e", "process.stdout.write(String(process.pid))"],
            {
                encoding: "utf8",
            },
        ).stdout
        const pid = Number(out)
        if (Number.isInteger(pid) && pid > 0 && processIsGone(pid)) return pid
    }
    assert.fail("premise: could not obtain a PID the OS reports as gone")
}

const REPORT_OWN = `console.log(JSON.stringify({ own: (await import("node:os")).tmpdir() }))`

describe("test-process temp isolation (runner preload)", () => {
    it("an explicit evidence-retention run keeps its owned root and skips the stale-root sweep", () => {
        const sandbox = mkdtempSync(join(tmpdir(), "retain-"))
        const stale = join(sandbox, TEMP_ROOT_NAME, `${exitedPid()}`)
        mkdirSync(stale, { recursive: true })
        writeFileSync(join(stale, "evidence.txt"), "retained")
        const old = new Date(Date.now() - 60 * 60 * 1000)
        utimesSync(stale, old, old)
        const report = runPreloaded(sandbox, REPORT_OWN, { ICM_TEST_RETAIN_ROOTS: "1" })
        assert.ok(existsSync(report.own), "the owned process root survives exit")
        assert.equal(readFileSync(join(stale, "evidence.txt"), "utf8"), "retained",
            "retaining this run must not sweep earlier evidence")
    })

    it("fixtures land in this process's own folder under icm-test", () => {
        const original = process.env.ICM_TEST_TMP_ORIGINAL
        assert.ok(original && isAbsolute(original), `ICM_TEST_TMP_ORIGINAL is ${original}`)
        const own = tmpdir()
        const runRoot = join(original, TEMP_ROOT_NAME)
        assert.ok(
            own.startsWith(runRoot + sep),
            `tmpdir() is ${own}, expected a folder in ${runRoot}`,
        )
        assert.match(basename(own), new RegExp(`^${process.pid}(-\\d+)?$`))
        for (const name of ["TEMP", "TMP", "TMPDIR"]) assert.equal(process.env[name], own, name)
        assert.equal(
            TMP_AT_IMPORT,
            own,
            "a value captured at module import is already the own folder",
        )
        assert.ok(
            process.env.XDG_DATA_HOME?.startsWith(own + sep),
            "XDG_DATA_HOME must sit inside the folder the exit hook removes",
        )
        assert.equal(dirname(mkdtempSync(join(tmpdir(), "guard-"))), own)
    })

    it("a preloaded process removes its folder at exit and leaves the rest of the root alone", () => {
        const sandbox = mkdtempSync(join(tmpdir(), "sandbox-"))
        const control = join(sandbox, "not-made-by-a-test")
        mkdirSync(control)
        writeFileSync(join(control, "keep.txt"), "keep")
        const capture = join(sandbox, "capture.mjs")
        writeFileSync(
            capture,
            'import { tmpdir } from "node:os"\nexport const captured = tmpdir()\n',
        )

        const report = runPreloaded(
            sandbox,
            `import { existsSync, mkdtempSync } from "node:fs"
            import { join } from "node:path"
            import { tmpdir } from "node:os"
            const { captured } = await import(${JSON.stringify(pathToFileURL(capture).href)})
            const fixture = mkdtempSync(join(tmpdir(), "fixture-"))
            console.log(JSON.stringify({ own: tmpdir(), captured, fixture, made: existsSync(fixture) }))`,
        )

        assert.ok(report.own.startsWith(join(sandbox, TEMP_ROOT_NAME) + sep), report.own)
        assert.equal(
            report.captured,
            report.own,
            "a module capturing tmpdir() at import sees the own folder",
        )
        assert.equal(report.fixture && dirname(report.fixture), report.own)
        assert.equal(report.made, true, "premise: the fixture existed while the process ran")
        assert.equal(existsSync(report.own), false, "the process's folder is gone after it exits")
        assert.deepEqual(readdirSync(join(sandbox, TEMP_ROOT_NAME)), [])
        assert.equal(
            existsSync(join(control, "keep.txt")),
            true,
            "a folder the tests did not make is untouched",
        )
    })

    it("the startup sweep removes only folders whose processes are gone and that sat unmodified", () => {
        const sandbox = mkdtempSync(join(tmpdir(), "sandbox-"))
        const root = join(sandbox, TEMP_ROOT_NAME)
        const folder = (name: string): string => {
            const path = join(root, name)
            mkdirSync(path, { recursive: true })
            return path
        }
        const deadPid = exitedPid()
        const outside = join(sandbox, "outside")
        mkdirSync(outside)
        writeFileSync(join(outside, "keep.txt"), "keep")

        // Each kept folder differs from a removed one in exactly one condition.
        const stale = folder(`${deadPid}`)
        writeFileSync(join(stale, "fixture.bin"), "x")
        symlinkSync(outside, join(stale, "link-out"), "junction")
        const deadTree = folder(join(`${deadPid}-dtree0`, `${deadPid}-dmid00`, `${deadPid}-dleaf0`))
        const liveOwner = folder(`${process.pid}-live00`)
        const young = folder(`${deadPid}-young0`)
        const liveNested = folder(join(`${deadPid}-nest00`, `${process.pid}`))
        const liveDeep = folder(
            join(`${deadPid}-deep00`, `${deadPid}-dmid00`, `${process.pid}-leaf00`),
        )
        const unrelated = folder("notes")
        const top = (path: string): string => join(root, relative(root, path).split(sep)[0])
        const hourAgo = new Date(Date.now() - 60 * 60 * 1000)
        for (const path of [stale, deadTree, liveOwner, liveNested, liveDeep, unrelated])
            utimesSync(top(path), hourAgo, hourAgo)

        runPreloaded(sandbox, REPORT_OWN)

        assert.equal(existsSync(stale), false, "owner gone and unmodified for an hour: removed")
        assert.equal(existsSync(top(deadTree)), false, "every nested owner gone too: removed")
        assert.equal(
            existsSync(join(outside, "keep.txt")),
            true,
            "a link inside is removed, never followed",
        )
        assert.deepEqual(
            readdirSync(root).sort(),
            [liveOwner, young, liveNested, liveDeep, unrelated].map((p) => basename(top(p))).sort(),
            "kept: live owner, recently modified, live nested process at depth one and at depth " +
                "two, not a test folder — and nothing else",
        )
    })

    it("the sweep never enters a linked icm-test", () => {
        const deadPid = exitedPid()
        const hourAgo = new Date(Date.now() - 60 * 60 * 1000)
        const stageVictim = (base: string): string => {
            const victim = join(base, `${deadPid}-victim`)
            mkdirSync(victim, { recursive: true })
            utimesSync(victim, hourAgo, hourAgo)
            return victim
        }
        // Control: the same aged, dead-owned folder under a real root is removed.
        const plain = mkdtempSync(join(tmpdir(), "sandbox-"))
        const plainVictim = stageVictim(join(plain, TEMP_ROOT_NAME))
        runPreloaded(plain, REPORT_OWN)
        assert.equal(existsSync(plainVictim), false, "control: a real root is swept")

        const linked = mkdtempSync(join(tmpdir(), "sandbox-"))
        // On POSIX, the new per-user root must not redirect its stale sweep
        // into the old shared tree, even if that tree is reachable by a link.
        const target = join(linked, process.platform === "win32" ? "somewhere-else" : "icm-test")
        const linkedVictim = stageVictim(target)
        symlinkSync(target, join(linked, TEMP_ROOT_NAME), "junction")
        runPreloaded(linked, REPORT_OWN)
        assert.equal(existsSync(linkedVictim), true, "a linked root is not swept")
    })

    it(
        "T-G1: POSIX roots are private and ignore an inaccessible legacy shared root",
        { skip: process.platform === "win32" },
        () => {
            const sandbox = mkdtempSync(join(tmpdir(), "sandbox-"))
            const legacy = join(sandbox, "icm-test")
            mkdirSync(legacy, { mode: 0o000 })
            try {
                const report = runPreloaded(
                    sandbox,
                    `import { statSync } from "node:fs"
                    import { tmpdir } from "node:os"
                    console.log(JSON.stringify({ own: tmpdir(), ownMode: statSync(tmpdir()).mode & 0o777 }))`,
                )
                const runRoot = join(sandbox, `icm-test-${process.getuid!()}`)
                assert.equal(dirname(report.own), runRoot)
                assert.equal(statSync(runRoot).mode & 0o777, 0o700)
                assert.equal(report.ownMode, 0o700)
                assert.equal(statSync(legacy).mode & 0o777, 0o000, "the legacy root is untouched")
            } finally {
                chmodSync(legacy, 0o700)
            }
        },
    )

    it("a process whose PID already names a leftover folder takes <pid>-<n> and leaves it be", () => {
        // The process makes `<own pid>` first — a dead process's leftover under a reused PID — and
        // only then loads the preload, nested under `sandbox`.
        const sandbox = mkdtempSync(join(tmpdir(), "sandbox-"))
        const result = spawnSync(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `import { mkdirSync, writeFileSync } from "node:fs"
                import { join } from "node:path"
                const leftover = join(${JSON.stringify(sandbox)}, String(process.pid))
                mkdirSync(leftover)
                writeFileSync(join(leftover, "keep.txt"), "keep")
                await import(${JSON.stringify(PRELOAD_URL)})
                const { tmpdir } = await import("node:os")
                console.log(JSON.stringify({ own: tmpdir(), leftover }))`,
            ],
            {
                encoding: "utf8",
                env: { ...process.env, ICM_TEST_RETAIN_ROOTS: "0", TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox },
            },
        )
        assert.equal(result.status, 0, result.stderr)
        const report = JSON.parse(result.stdout.trim()) as { own: string; leftover: string }
        assert.equal(report.own, `${report.leftover}-1`, "the next free name")
        assert.equal(
            existsSync(join(report.leftover, "keep.txt")),
            true,
            "the leftover is untouched",
        )
        assert.equal(existsSync(report.own), false, "its own folder is gone after it exits")
    })

    it("a process a test spawns nests in the test's folder and removes its own at exit", () => {
        const report = runPreloaded(null, REPORT_OWN)
        assert.equal(dirname(report.own), tmpdir(), "nested in this process's folder")
        assert.match(basename(report.own), /^\d+(-\d+)?$/)
        assert.equal(existsSync(report.own), false, "its folder is gone after it exits")
    })

    it("exit keeps the whole folder while a nested process is still running", () => {
        const sandbox = mkdtempSync(join(tmpdir(), "sandbox-"))
        const ready = join(sandbox, "child.json")
        const release = join(sandbox, "release")
        // The child publishes its report atomically, then stays alive until the test releases it
        // (or a minute passes), so the observation window does not depend on scheduling.
        const childScript = `import { existsSync, mkdtempSync, renameSync, writeFileSync } from "node:fs"
            import { join } from "node:path"
            import { tmpdir } from "node:os"
            const fixture = mkdtempSync(join(tmpdir(), "fixture-"))
            writeFileSync(${JSON.stringify(`${ready}.part`)},
                JSON.stringify({ own: tmpdir(), fixture, pid: process.pid }))
            renameSync(${JSON.stringify(`${ready}.part`)}, ${JSON.stringify(ready)})
            const deadline = Date.now() + 60000
            const timer = setInterval(() => {
                if (existsSync(${JSON.stringify(release)}) || Date.now() > deadline) clearInterval(timer)
            }, 50)`
        // The parent makes an input the child could read, starts the detached child, waits for its
        // report, and exits while the child still runs.
        const parent = runPreloaded(
            sandbox,
            `import { spawn } from "node:child_process"
            import { existsSync, writeFileSync } from "node:fs"
            import { join } from "node:path"
            import { tmpdir } from "node:os"
            const input = join(tmpdir(), "input-for-child.txt")
            writeFileSync(input, "shared")
            const child = spawn(process.execPath, ["--import", ${JSON.stringify(PRELOAD_URL)},
                "--input-type=module", "-e", ${JSON.stringify(childScript)}],
                { detached: true, stdio: "ignore", windowsHide: true })
            child.unref()
            const sleep = new Int32Array(new SharedArrayBuffer(4))
            for (let i = 0; i < 400 && !existsSync(${JSON.stringify(ready)}); i++)
                Atomics.wait(sleep, 0, 0, 50)
            console.log(JSON.stringify({ own: tmpdir(), fixture: input }))`,
        )

        let child: { own: string; fixture: string; pid: number } | null = null
        try {
            child = JSON.parse(readFileSync(ready, "utf8"))
            assert.ok(child)
            assert.equal(dirname(child.own), parent.own, "premise: the child nested in the parent")
            assert.equal(processIsGone(child.pid), false, "premise: the child outlived the parent")
            assert.equal(existsSync(child.fixture), true, "the running child's fixture survives")
            assert.equal(
                parent.fixture && existsSync(parent.fixture),
                true,
                "so does the rest of the parent's folder, which the child may still read",
            )
        } finally {
            writeFileSync(release, "")
            const pid = child?.pid
            if (pid) {
                const sleep = new Int32Array(new SharedArrayBuffer(4))
                for (let i = 0; i < 200 && !processIsGone(pid); i++) Atomics.wait(sleep, 0, 0, 50)
                if (!processIsGone(pid)) process.kill(pid)
            }
        }
        assert.equal(processIsGone(child.pid), true, "premise: the child finished once released")
        assert.equal(existsSync(child.own), false, "the child removed its own folder at its exit")
    })
})
