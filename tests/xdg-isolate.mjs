/**
 * TEST-PROCESS STORAGE AND TEMP ISOLATION — loaded via `--import` by the `test` / `test:file` scripts.
 *
 * WHY A PRELOAD RATHER THAN PER-FILE BLOCKS. ICM resolves its sidecar directory from
 * `XDG_DATA_HOME` (`lib/state/persistence.ts`, `storageBase()`). A test process inherits the
 * operator's real value, so any suite reaching persistence writes into the LIVE deployed corpus at
 * `<XDG_DATA_HOME>/opencode/storage/plugin/icm`. That is not hypothetical: a full-suite run left
 * `ses_test`, `ses_persist_ok`, `ses_ri` and `ses_parent…` there, and after the v6 bump those files
 * are stamped at a version the deployed v3 build hard-refuses — pollution that has already misled
 * agents into misreading the corpus during CP-040.
 * Config, state and cache need the same floor: even a silent Logger resolves its log root, and
 * `getConfig` reads or creates a global config. Inheriting those homes reaches the operator's
 * live files before any individual test gets a chance to isolate itself (CP-ctx-072 S-1).
 *
 * Fixing it file-by-file is whack-a-mole: B5 fixed five files and a full run still left four
 * sidecars from ~14 others, and the class regrows with every test written. `--import` runs before
 * the entry module in EVERY `node --test` child process, so one assignment here covers the file
 * nobody has written yet. That is the whole reason this is a runner concern and not a test concern.
 *
 * TEMP FOLDERS HAVE THE SAME SHAPE. Fixtures call `mkdtempSync(join(tmpdir(), …))` and almost none
 * remove what they made. Agent shells point `TEMP`/`TMP`/`TMPDIR` at a shared root nothing cleans,
 * and by 2026-09-30 about 215,000 fixture folders (~2.9 TB) had piled up there (SAMS
 * context-management:1706). So this preload also gives each process its own temp folder and
 * removes it at exit:
 *
 *     <inherited temp>/icm-test-<uid>/<pid>/    one per test-file process (POSIX)
 *         <pid>/                          a preloaded process a test spawns nests here
 *         xdg/                            XDG_DATA_HOME
 *         config/, state/, cache/         the other three XDG homes; one removal covers all
 *
 * Windows keeps `<inherited temp>/icm-test/<pid>/`: paths under it approach the 260-character limit.
 * POSIX roots include the uid so one user's test run cannot block another's. The root name marks
 * what owns the folder and bounds the sweep; `<pid>` is how the
 * sweep tells a live owner from a dead one. `<pid>-<n>` is used only when `<pid>` is already taken
 * by a dead process's leftover whose PID the OS has reused, and for the sweep's claims.
 *
 * `os.tmpdir()` reads `TEMP` (Windows) / `TMPDIR` (POSIX) at CALL time, so fixtures created after
 * this point land inside, including ones captured at a test module's import. Spawned children
 * inherit the variables unless a test replaces them. Measured on Node 24.12.
 *
 * WHERE THE PRELOAD RUNS. Node 24's `--test` orchestrator does NOT run `--import` modules; only the
 * per-file children do (measured). So each test-file process is top-level here, and there is no
 * parent whose exit would catch a killed child. The startup sweep below is what does that.
 *
 * ORDER: `--import tsx` BEFORE this file. tsx fixes its transform-cache folder from `os.tmpdir()`
 * when it loads (`tsx/dist/temporary-directory-*.mjs`). Loaded after this preload, its cache would
 * move into each process's temp folder and be discarded at exit. The other order is still correct,
 * only uncached.
 *
 * LAYERING. This is a FLOOR, not a ceiling. It runs before the test module, so a file that sets its
 * own XDG homes at top level still wins — and keeps isolating itself even when
 * invoked without this preload.
 *
 * ⚠ DELIBERATELY NOT RESTORED. "Restore what you changed" is the reflex and here it re-opens the
 * corpus: `saveSessionState` awaits `ensureStorageDir()` and only THEN resolves
 * `getSessionFilePath()`, and saves are fire-and-forget through the DD-6 write queue — so handing
 * the live path back mid-await lands the write in the real corpus anyway. Measured during B5, not
 * theorised. Each test file is its own child process, so there is nothing for a restore to protect.
 *
 * THE ORIGINAL BASES ARE STASHED, not discarded, so `xdg-isolation.test.ts` can assert against the
 * paths this preload actually diverted away from rather than against values it computed itself.
 * `ICM_TEST_TMP_ORIGINAL` also marks a process a preloaded test spawned: it nests in its parent's
 * folder instead of starting a new one.
 */
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs"
import { register } from "node:module"

// Source tests use the accepted export; packet/stock-host children deliberately do not.
register(new URL("./c0-runtime-alias.mjs", import.meta.url), {
    data: {
        useC0: process.env.ICM_TEST_NO_C0_ALIAS !== "1",
        packetHost: process.env.ICM_TEST_PACKET_HOST,
        runtimeModule: process.env.ICM_TEST_CONTEXT_RUNTIME_MODULE,
    },
})

const TEMP_ROOT_NAME = process.platform === "win32" ? "icm-test" : `icm-test-${process.getuid()}`
const DIRECTORY_OPTIONS = process.platform === "win32" ? {} : { mode: 0o700 }
// Explicit evidence-retention runs keep their owned process roots, including failed runs.
// This changes neither storage isolation nor the default sweep/teardown contract.
const RETAIN_ROOTS = process.env.ICM_TEST_RETAIN_ROOTS === "1"
// A folder is swept only when no process that owns it, or any folder nested in it, is alive, AND
// it has sat unmodified this long. Liveness is the proof; the age is a margin, not a second proof:
// a folder's mtime moves only when an entry directly inside it is created, removed or renamed.
// ASSUMPTION: every process using this root shares one PID namespace. A process in another one —
// e.g. WSL pointed at a Windows temp folder — reads as gone. WSL's own temp is /tmp by default.
const STALE_AFTER_MS = 10 * 60 * 1000
const OWNED_NAME = /^(\d+)(?:-|$)/
// One counter for this process's `<pid>-<n>` names, so its own folder and its claims never collide.
let serial = 0
const nextName = () => `${process.pid}-${++serial}`
// Deeper than any chain of preloaded processes the suite spawns; a deeper tree is treated as live.
const MAX_NESTING = 8

// ── Temp ────────────────────────────────────────────────────────────────────────────────────────
const nested = process.env.ICM_TEST_TMP_ORIGINAL !== undefined
if (!nested) process.env.ICM_TEST_TMP_ORIGINAL = tmpdir()
const runRoot = nested ? tmpdir() : join(process.env.ICM_TEST_TMP_ORIGINAL, TEMP_ROOT_NAME)
mkdirSync(runRoot, { recursive: true, ...DIRECTORY_OPTIONS })
// A linked root would send the sweep into whatever it points at, so a link is never swept.
if (!nested && !RETAIN_ROOTS && !lstatSync(runRoot).isSymbolicLink()) sweepStaleFolders(runRoot)

const ownTemp = makeOwnFolder(runRoot)
process.env.TEMP = ownTemp
process.env.TMP = ownTemp
process.env.TMPDIR = ownTemp

// ── XDG ─────────────────────────────────────────────────────────────────────────────────────────
// Resolve the inherited base by production's own rule (`storageBase()`), so the stash names the
// real deployed location even when `XDG_DATA_HOME` is unset and the homedir default would apply.
process.env.ICM_TEST_XDG_ORIGINAL = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
// Inside the process's own temp folder, so the one removal below covers it. Kept short: persistence
// paths under it are long, and the Windows 260-character limit is close.
process.env.XDG_DATA_HOME = join(ownTemp, "xdg")
process.env.XDG_CONFIG_HOME = join(ownTemp, "config")
process.env.XDG_STATE_HOME = join(ownTemp, "state")
process.env.XDG_CACHE_HOME = join(ownTemp, "cache")
// Presence marker: lets the guard test distinguish "preload ran" from "this file happened to set
// its own XDG", which are indistinguishable from the value alone.
process.env.ICM_TEST_XDG_ISOLATED = "1"

// Host-session bindings. A shell an OpenCode v2 agent runs in carries its home's live config folder and
// database and ITS OWN session's ICM IPC handle. A test must never read the live config (a second
// deferred config toast from it failed host-v2-foundation in a v2-home Full) or be able to reach a live
// session's IPC. Tests that need one of these set their own value and restore it.
for (const name of [
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG",
    "OPENCODE_DB",
    "OPENCODE_SESSION_ID",
    "OPENCODE_TOOL_CALL_ID",
    "ICM_IPC_URL",
    "ICM_IPC_TOKEN",
    "ICM_SESSION_ID",
    "ICM_CALL_ID",
    "ICM_MESSAGE_ID",
    "ICM_SHELL_SOURCE",
    "ICM_CLI",
])
    delete process.env[name]
// Cost fix S1: raw policy-basis rows are shared, not cloned, so every test run freezes the rows
// `mapRows` creates and any in-place writer throws (`lib/host/v2/evidence.ts` `sealRawRows`).
// Set `ICM_TEST_RAW_FREEZE=0` only to bisect a failure; the guard test asserts it is on.
if (process.env.ICM_TEST_RAW_FREEZE === undefined) process.env.ICM_TEST_RAW_FREEZE = "1"

// Best-effort teardown. A locked handle on Windows must not fail the run, and by `exit` every
// pending fire-and-forget write is moot regardless. Recursive removal deletes a link inside the
// folder without following it (measured with a junction on Node 24.12). While a preloaded process
// a test left running is nested here, the WHOLE folder stays — that process may still read anything
// in it. A later sweep removes it once that process ends, as it does whatever a crash, a kill or a
// held handle leaves behind.
process.on("exit", () => {
    if (RETAIN_ROOTS) return
    try {
        if (!hasLiveNestedOwner(ownTemp, 0)) removeTree(ownTemp)
    } catch {
        /* failing teardown must never fail the suite */
    }
})

/** `<pid>`, or `<pid>-<n>` if a dead process with this PID left `<pid>` behind. */
function makeOwnFolder(root) {
    for (let name = String(process.pid); ; name = nextName()) {
        try {
            mkdirSync(join(root, name), DIRECTORY_OPTIONS)
            return join(root, name)
        } catch (error) {
            if (error?.code !== "EEXIST") throw error
        }
    }
}

function removeTree(path) {
    rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 })
}

/** True only when the OS reports no such process. Any other answer — alive, or EPERM — keeps it. */
function processIsGone(pid) {
    try {
        process.kill(pid, 0)
        return false
    } catch (error) {
        return error?.code === "ESRCH"
    }
}

/** A `<pid>-…` folder is live while its process, or the owner of any folder nested in it, is. */
function isLive(path, pid, depth) {
    return !processIsGone(pid) || hasLiveNestedOwner(path, depth + 1)
}

function hasLiveNestedOwner(path, depth) {
    if (depth > MAX_NESTING) return true
    for (const entry of readdirSync(path, { withFileTypes: true })) {
        const match = entry.isDirectory() ? OWNED_NAME.exec(entry.name) : null
        if (match && isLive(join(path, entry.name), Number(match[1]), depth)) return true
    }
    return false
}

/**
 * Remove folders left in `root` by test processes that were killed or crashed.
 *
 * Only `<pid>` and `<pid>-…` directories directly in `root` are candidates; links are never
 * followed or treated as folders (`lstat`, and `Dirent` types). A candidate is first renamed to
 * `<own pid>-<n>`, so concurrent test processes do not all delete the same folder, and one that
 * dies mid-removal leaves a folder the next run sees as stale again. A rename that fails — another
 * process claimed it, or a handle inside is still open — leaves it for a later run.
 */
function sweepStaleFolders(root) {
    let names
    try {
        names = readdirSync(root)
    } catch {
        return
    }
    const now = Date.now()
    for (const name of names) {
        const match = OWNED_NAME.exec(name)
        if (!match) continue
        const path = join(root, name)
        try {
            const stat = lstatSync(path)
            if (!stat.isDirectory()) continue
            if (now - stat.mtimeMs < STALE_AFTER_MS) continue
            if (isLive(path, Number(match[1]), 0)) continue
            const claimed = join(root, nextName())
            renameSync(path, claimed)
            removeTree(claimed)
        } catch {
            /* leave it for a later run */
        }
    }
}
