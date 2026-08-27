/**
 * TEST-PROCESS STORAGE ISOLATION — loaded via `--import` by the `test` / `test:file` scripts.
 *
 * WHY A PRELOAD RATHER THAN PER-FILE BLOCKS. ICM resolves its sidecar directory from
 * `XDG_DATA_HOME` (`lib/state/persistence.ts`, `storageBase()`). A test process inherits the
 * operator's real value, so any suite reaching persistence writes into the LIVE deployed corpus at
 * `<XDG_DATA_HOME>/opencode/storage/plugin/icm`. That is not hypothetical: a full-suite run left
 * `ses_test`, `ses_persist_ok`, `ses_ri` and `ses_parent…` there, and after the v6 bump those files
 * are stamped at a version the deployed v3 build hard-refuses — pollution that has already misled
 * agents into misreading the corpus during CP-040.
 *
 * Fixing it file-by-file is whack-a-mole: B5 fixed five files and a full run still left four
 * sidecars from ~14 others, and the class regrows with every test written. `--import` runs before
 * the entry module in EVERY `node --test` child process, so one assignment here covers the file
 * nobody has written yet. That is the whole reason this is a runner concern and not a test concern.
 *
 * LAYERING. This is a FLOOR, not a ceiling. It runs before the test module, so a file that sets its
 * own `XDG_DATA_HOME` at top level (five do) still wins — and keeps isolating itself even when
 * invoked without this preload.
 *
 * ⚠ DELIBERATELY NOT RESTORED. "Restore what you changed" is the reflex and here it re-opens the
 * corpus: `saveSessionState` awaits `ensureStorageDir()` and only THEN resolves
 * `getSessionFilePath()`, and saves are fire-and-forget through the DD-6 write queue — so handing
 * the live path back mid-await lands the write in the real corpus anyway. Measured during B5, not
 * theorised. Each test file is its own child process, so there is nothing for a restore to protect.
 *
 * THE ORIGINAL BASE IS STASHED, not discarded, so `xdg-isolation.test.ts` can assert against the
 * path this preload actually diverted away from rather than against a value it computed itself.
 */
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { rmSync } from "node:fs"
import { randomUUID } from "node:crypto"

// Resolve the inherited base by production's own rule (`storageBase()`), so the stash names the
// real deployed location even when `XDG_DATA_HOME` is unset and the homedir default would apply.
process.env.ICM_TEST_XDG_ORIGINAL = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")

const isolated = join(tmpdir(), "icm-test-xdg", `${process.pid}-${randomUUID()}`)
process.env.XDG_DATA_HOME = isolated
// Presence marker: lets the guard test distinguish "preload ran" from "this file happened to set
// its own XDG", which are indistinguishable from the value alone.
process.env.ICM_TEST_XDG_ISOLATED = "1"

// Best-effort teardown. The directory is only ever created by a test that actually writes, so this
// is usually a no-op; `force` covers that case. A locked handle on Windows must not fail the run,
// and by `exit` every pending fire-and-forget write is moot regardless.
process.on("exit", () => {
    try {
        rmSync(isolated, { recursive: true, force: true })
    } catch {
        /* stale temp dirs are harmless; failing teardown must never fail the suite */
    }
})
