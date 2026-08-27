import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { isAbsolute, join } from "node:path"
import { homedir, tmpdir } from "node:os"
import { getSessionFilePath } from "../lib/state/persistence.js"

/**
 * THE GUARD FOR THE RUNNER PRELOAD (`tests/xdg-isolate.mjs`).
 *
 * This file deliberately does NOT set `XDG_DATA_HOME` itself — that is what makes it discriminate.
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
