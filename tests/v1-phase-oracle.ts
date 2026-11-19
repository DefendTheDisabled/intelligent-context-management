// THE v1 ORACLES: one resolution for every suite that runs ICM's earlier line for OpenCode 1.x (v1) as the
// expected policy. Each oracle is a separate checkout named by an environment variable; there is no default
// path. tests/README.md says how to make one.
//
//   ICM_V1_PHASE_ORACLE      an untouched v1 checkout at V1_ORACLE_PIN (a detached worktree of this
//                            repository at that commit, with `npm ci` and `npm run generate:prompts`).
//                            Each suite's own `git diff --exit-code <pin>` proves the checkout is untouched.
//   ICM_V1_PRESENTER_ORACLE  a v1 checkout carrying CP-ctx-083's applied-call presentation, for the
//                            applied-call comparison in host-v2-applied-calls.test.ts.
//   ICM_V1_ORACLE_GIT_ROOT   optional: the Git repository the in-process v1 loader reads pinned blobs from
//                            (tests/instruments/icm3-pinned-v1.ts); defaults to this checkout.
//
// Unset: each test that needs an oracle is SKIPPED with a message naming the variable, never run against a
// substitute. Set ICM_REQUIRE_V1_ORACLES=1 to make an unset oracle a failure instead, so a maintainer's full
// run cannot pass by skipping them.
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

/** The configured oracle root; throws a message naming the variable and the pin when unset. */
export function v1PhaseOracle(): string {
    const configured = configuredV1PhaseOracle()
    if (!configured) throw new Error(V1_ORACLE_REQUIRED)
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
