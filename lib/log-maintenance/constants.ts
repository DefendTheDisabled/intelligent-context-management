/**
 * CP-044 C-12 module constants.
 *
 * These are deliberately **not** config keys. They retire no named user
 * requirement, and exposing them would mean seven new edit sites plus schema
 * and deployed config for parameters nobody should tune. C-12 is the only
 * statement of that rationale in the CP; it is restated here so the next reader
 * of this file has the defence against "make these configurable" in hand.
 */

/**
 * 30 missed scheduled heartbeats. Sweep duration is irrelevant while the
 * heartbeat advances, so this is an economy-only stale-lease threshold and
 * never a claim that the prior owner is dead (D-10, D-12).
 */
export const STALE_LOCK_MINUTES = 15

/**
 * How long an unverified `<gen>.<pid>.<rand>.tmp` must go untouched before
 * §5.3.7 row 4 discards it and retries the archive from the surviving
 * originals.
 *
 * **Deliberately a separate constant from `STALE_LOCK_MINUTES`, despite the
 * equal value.** They are semantically independent: one is an economy-only
 * *stale-lease* threshold expressed in missed heartbeats (D-10, D-12), the
 * other is a *quiescence heuristic* for an abandoned compression temp. Sharing
 * one binding meant tuning the lock silently retimed reconciliation, and the
 * lock constant's own documentation describes only the lease — so a reader
 * changing it had nothing telling them what else moved.
 *
 * Age is a sound criterion *here* and nowhere else in this design: discarding a
 * temp another process is still writing costs recompression, never data,
 * because the detached originals are intact beside it. D-17/D-18 forbid age
 * standing in for writer quiescence only where the consequence is destroying
 * the only copy.
 */
export const STALE_STAGING_TEMP_MINUTES = 15

/** Scheduled heartbeat cadence; also beaten explicitly at phase boundaries. */
export const HEARTBEAT_SECONDS = 30

/**
 * The crash window between `wx` and the owner-record write. A lock that is both
 * unparseable and older than this grace is abandoned; below it the sweeper
 * declines. Fail closed, not fail open.
 */
export const MALFORMED_LOCK_GRACE_SECONDS = 60

/**
 * D-20: two is the smallest complete reading. One unresolved sweep may be
 * transient; the second establishes that retry alone is not clearing it.
 */
export const BACKPRESSURE_UNRESOLVED_SWEEPS = 2

/** D-16's reversal condition: share of `logicalCorpusBytes`, across three sweeps. */
export const RESIDUAL_REVERSAL_SHARE = 0.1
export const RESIDUAL_REVERSAL_SWEEPS = 3

/**
 * D-21 bounds the activity log to `retainDays` active days plus a margin, so a
 * live generation stays resolvable while the file stays small (~50 entries at
 * the resolved `retainDays` of 45).
 */
export const ACTIVITY_LOG_MARGIN_DAYS = 5

export const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000

/**
 * CP-ctx-071 C2/C3 (D-11): an empty session or debug-log date folder is removed
 * only once its own modification time is at least this old. It keeps a folder a
 * writer has just created, before its first file, out of reach, which is what
 * lets the writers retry only once; a day equals the default sweep spacing.
 */
export const EMPTY_FOLDER_MIN_AGE_HOURS = 24

/**
 * Error codes with which removing an empty folder means "not now" rather than a
 * fault: something was written into it, another program holds it, or it is
 * already gone. Such a folder is left for a later sweep without reporting.
 */
export const TRANSIENT_FOLDER_REFUSAL_CODES: readonly string[] = [
    "ENOENT",
    "ENOTEMPTY",
    "EEXIST",
    "EBUSY",
    "EPERM",
    "EACCES",
]

export const SWEEP_LOCK_FILENAME = ".sweep.lock"
export const SWEEP_STATE_FILENAME = ".sweep-state.json"
export const QUARANTINE_FILENAME = ".quarantine.json"
export const STAGING_DIRNAME = "staging"
export const CONTEXT_DIRNAME = "context"
