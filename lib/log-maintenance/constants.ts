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

export const SWEEP_LOCK_FILENAME = ".sweep.lock"
export const SWEEP_STATE_FILENAME = ".sweep-state.json"
export const QUARANTINE_FILENAME = ".quarantine.json"
export const STAGING_DIRNAME = "staging"
export const CONTEXT_DIRNAME = "context"
