// Where the full suite finds the other checkouts and tools some tests read. The public tests
// (`npm run test:public`) need none of these. tests/README.md describes running the full suite.
import { execFileSync } from "node:child_process"

/** An acf-opencode clone holding the commits the tests pin, c0-pin.json's among them. */
export function hostRepo(): string {
    const repo = process.env.ICM_HOST_REPO
    if (!repo)
        throw new Error(
            "Set ICM_HOST_REPO to an acf-opencode clone holding the pinned commits (see tests/README.md).",
        )
    return repo
}

/**
 * Whether a maintainer has asked for every maintainer-only input: ICM_REQUIRE_V1_ORACLES=1 turns the v1
 * oracle skips and the maintainer-only host-commit skips below into failures, so a full run cannot pass by
 * skipping them.
 */
export const requireMaintainerInputs = (): boolean => process.env.ICM_REQUIRE_V1_ORACLES === "1"

/**
 * The `skip` option for a test that reads a MAINTAINER-ONLY acf-opencode commit: one from acf-opencode's
 * unpublished 1.x line, which public clones do not hold (tests/host-pins.json lists them). The skip reason
 * names the commit when the clone lacks it. False, so the test runs, when the clone holds it; when
 * ICM_HOST_REPO is unset or is not a Git repository (the test then fails naming the problem, as other
 * full-suite tests do); and under ICM_REQUIRE_V1_ORACLES=1.
 */
export function maintainerHostCommitSkip(commit: string): string | false {
    if (requireMaintainerInputs()) return false
    const repo = process.env.ICM_HOST_REPO?.trim()
    if (!repo) return false
    try {
        execFileSync("git", ["-C", repo, "rev-parse", "--git-dir"], { stdio: "ignore" })
    } catch {
        return false
    }
    try {
        execFileSync("git", ["-C", repo, "cat-file", "-e", `${commit}^{commit}`], { stdio: "ignore" })
        return false
    } catch {
        return (
            `needs acf-opencode commit ${commit.slice(0, 10)}, which is maintainer-only (from acf-opencode's ` +
            "unpublished 1.x line) and absent from ICM_HOST_REPO; see tests/README.md"
        )
    }
}

/** The Bun executable acf-opencode's build runs on (1.4.2), for instruments that start host code. */
export function hostBun(): string {
    const bun = process.env.ICM_HOST_BUN
    if (!bun) throw new Error("Set ICM_HOST_BUN to a Bun executable, 1.4.2 or later (see tests/README.md).")
    return bun
}
