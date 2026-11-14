// Author: Partner-Opus 2026-11-13 (test-only; Director ruling re ISC 18893)
//
// THE v1 PHASE ORACLE: one resolution for every suite that runs pinned v1 code (V1_ORACLE_PIN) as the
// expected policy. Canonical v1 (C:/ai-work/DTD/context-management/intelligent-context-management) moved past
// the pin (CP-083's v1 landing, 2ebd3ae7), so a suite may never assume that path: it reads the oracle from
// ICM_V1_PHASE_ORACLE, and the suite's own `git diff --exit-code <pin>` still proves the oracle is untouched.
//
// Standard recipe for Full:
//   ICM_V1_PHASE_ORACLE     = C:\ai-work\DTD\_agent-worktrees\context-management\intelligent-context-management\v1-oracle-92e6c4f\worktree
//                             (a detached linked worktree of canonical v1 at the pin, with npm ci and generate:prompts;
//                             never check out, branch or reset canonical itself)
//   ICM_V1_PRESENTER_ORACLE = C:\ai-work\DTD\context-management\intelligent-context-management
//                             (canonical now carries CP-083; an icm2-cp083 worktree also serves)
//   ICM_V1_ORACLE_GIT_ROOT  = the ICM 3.x worktree under test
// Unset is a failure that names the variable and the pin, never a silent fallback to canonical.
export const V1_ORACLE_PIN = "92e6c4f4528ee08ebfd58f9c5d9dd90db4ef6d8e"

export const V1_ORACLE_REQUIRED =
    `set ICM_V1_PHASE_ORACLE to an untouched v1 checkout at ${V1_ORACLE_PIN} ` +
    "(a detached worktree; canonical v1 has moved past the pin and is never the oracle by default)"

/** The configured oracle root, forward-slashed without a trailing slash; undefined when unset. */
export function configuredV1PhaseOracle(): string | undefined {
    const raw = process.env.ICM_V1_PHASE_ORACLE?.trim()
    return raw ? raw.replaceAll("\\", "/").replace(/\/+$/, "") : undefined
}

/** The configured oracle root; throws a message naming the variable and the pin when unset. */
export function v1PhaseOracle(): string {
    const root = configuredV1PhaseOracle()
    if (!root) throw new Error(V1_ORACLE_REQUIRED)
    return root
}
