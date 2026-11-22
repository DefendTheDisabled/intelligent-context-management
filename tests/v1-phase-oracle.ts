// THE v1 ORACLES: one resolution for every suite that runs ICM's earlier line for OpenCode 1.x (v1) as the
// expected policy. Each oracle is a separate checkout named by an environment variable; there is no default
// path. tests/README.md says how to make one.
//
//   ICM_V1_PHASE_ORACLE      an untouched v1 checkout at V1_ORACLE_PIN (a detached worktree of this
//                            repository at that commit, with `npm ci` and `npm run generate:prompts`).
//                            v1PhaseOracle() proves it before returning the path: the folder is the top of
//                            a Git checkout that holds the pin, and its tracked source, dependency
//                            declarations and epoch fixture match the pin (`git diff --quiet <pin>`).
//   ICM_V1_PRESENTER_ORACLE  a v1 checkout carrying CP-ctx-083's applied-call presentation, for the
//                            applied-call comparison in host-v2-applied-calls.test.ts.
//   ICM_V1_ORACLE_GIT_ROOT   optional: the Git repository the in-process v1 loader reads pinned blobs from
//                            (tests/instruments/icm3-pinned-v1.ts); defaults to this checkout.
//
// Unset: each test that needs an oracle is SKIPPED with a message naming the variable, never run against a
// substitute. Set ICM_REQUIRE_V1_ORACLES=1 to make an unset oracle a failure instead, so a maintainer's full
// run cannot pass by skipping them.
import { execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { resolve } from "node:path"

export const V1_ORACLE_PIN = "92e6c4f4528ee08ebfd58f9c5d9dd90db4ef6d8e"

export const V1_ORACLE_REQUIRED =
    `set ICM_V1_PHASE_ORACLE to an untouched v1 checkout at ${V1_ORACLE_PIN} ` +
    "(a detached worktree of this repository at that commit; see tests/README.md)"

export const V1_PRESENTER_ORACLE_REQUIRED =
    "set ICM_V1_PRESENTER_ORACLE to a v1 checkout carrying CP-ctx-083's applied-call presentation (see tests/README.md)"

const strict = (): boolean => process.env.ICM_REQUIRE_V1_ORACLES === "1"
const root = (name: string): string | undefined => {
    const raw = process.env[name]?.trim()
    return raw ? raw.replaceAll("\\", "/").replace(/\/+$/, "") : undefined
}

/** The configured oracle root, forward-slashed without a trailing slash; undefined when unset. */
export function configuredV1PhaseOracle(): string | undefined {
    return root("ICM_V1_PHASE_ORACLE")
}

/** What the phase oracle must match at V1_ORACLE_PIN: every file a suite imports or reads from it. */
const PHASE_ORACLE_PATHS = ["lib", "package.json", "package-lock.json", "tests/ordinary-epoch-fixture.ts"]
const verifiedPhaseOracles = new Set<string>()
const samePath = (a: string, b: string): boolean => {
    const norm = (p: string) => {
        const full = resolve(realpathSync.native(p))
        return process.platform === "win32" ? full.toLowerCase() : full
    }
    return norm(a) === norm(b)
}

/**
 * Proves, once per process and checkout, that the configured folder is untouched pinned v1 code, so a
 * comparison can never run against a substitute such as this checkout: the folder is the top of a Git
 * checkout, that checkout holds V1_ORACLE_PIN, and its tracked PHASE_ORACLE_PATHS equal the pin's.
 */
function verifyPhaseOracle(root: string): void {
    if (verifiedPhaseOracles.has(root)) return
    const refuse = (why: string): never => {
        throw new Error(`ICM_V1_PHASE_ORACLE (${root}) ${why}; ${V1_ORACLE_REQUIRED}`)
    }
    const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
    let top = ""
    try {
        top = git("rev-parse", "--show-toplevel")
    } catch {
        refuse("is not a Git checkout")
    }
    if (!samePath(top, root)) refuse(`is not the top of its Git checkout (${top})`)
    try {
        git("cat-file", "-e", `${V1_ORACLE_PIN}^{commit}`)
    } catch {
        refuse(`does not hold commit ${V1_ORACLE_PIN}`)
    }
    try {
        execFileSync("git", ["diff", "--quiet", V1_ORACLE_PIN, "--", ...PHASE_ORACLE_PATHS], {
            cwd: root,
            stdio: "ignore",
        })
    } catch {
        refuse(`differs from ${V1_ORACLE_PIN} in ${PHASE_ORACLE_PATHS.join(", ")}`)
    }
    verifiedPhaseOracles.add(root)
}

/**
 * The configured oracle root, proven untouched pinned code (verifyPhaseOracle); throws a message naming
 * the variable and the pin when it is unset or is not that code.
 */
export function v1PhaseOracle(): string {
    const configured = configuredV1PhaseOracle()
    if (!configured) throw new Error(V1_ORACLE_REQUIRED)
    verifyPhaseOracle(configured)
    return configured
}

/**
 * The `skip` option for a test that needs the phase oracle: `false` when it is configured (or when
 * ICM_REQUIRE_V1_ORACLES=1, so the test runs and fails naming the variable); otherwise the skip reason.
 */
export function v1OracleSkip(): string | false {
    return configuredV1PhaseOracle() || strict() ? false : `needs the v1 oracle: ${V1_ORACLE_REQUIRED}`
}

/** The configured presenter oracle root; undefined when unset. */
export function configuredV1PresenterOracle(): string | undefined {
    return root("ICM_V1_PRESENTER_ORACLE")
}

/** The configured presenter oracle root; throws a message naming the variable when unset. */
export function v1PresenterOracle(): string {
    const configured = configuredV1PresenterOracle()
    if (!configured) throw new Error(V1_PRESENTER_ORACLE_REQUIRED)
    return configured
}

/** The `skip` option for a test that needs the presenter oracle; see v1OracleSkip. */
export function v1PresenterOracleSkip(): string | false {
    return configuredV1PresenterOracle() || strict()
        ? false
        : `needs the v1 presenter oracle: ${V1_PRESENTER_ORACLE_REQUIRED}`
}
