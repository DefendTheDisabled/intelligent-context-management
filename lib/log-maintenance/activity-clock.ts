import { ACTIVITY_LOG_MARGIN_DAYS } from "./constants"

/**
 * The expiry clock (C-34, D-21, §5.3.3).
 *
 * `activityDay` counts distinct **active days** — wall dates on which at least
 * one snapshot was written — read from the leading 10 characters of
 * `<ISO-ms>.json` filenames under D-17's single form. It is **accumulated, not
 * recomputed**, because reaping deletes the raw filenames that are the evidence.
 *
 * Two properties govern everything in this module:
 *
 *  1. **Every failure mode errs toward retention.** Absent, truncated,
 *     unreadable, structurally invalid, or unresolvable all resolve to "no age",
 *     and nothing expires. A lost update leaves a stale-but-consistent block,
 *     which under-counts activity and therefore *defers* expiry as intended.
 *     That direction is what makes this admissible on a file the design
 *     elsewhere concedes can lose an update.
 *
 *  2. **A below-floor `<lastKey>` date is *unresolved*, not old.** Revision 16
 *     judged such a generation on `activityDay − floorDay` and called it a
 *     provable lower bound; it is not — that difference orders *lexical
 *     filename dates*, and a backward clock step can mint a below-floor name for
 *     a file created moments ago, which that rule would then expire.
 */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/**
 * A **real calendar date**, not merely a well-shaped one.
 *
 * The bare pattern accepts `2026-02-31`, and the runtime does not catch it
 * either: `Date.parse("2026-02-31T00:00:00.000Z")` silently *rolls over* to
 * March 3 rather than rejecting, so a date that never existed passes the regex
 * **and** yields a plausible instant. A rolled-over date still compares
 * lexically where its written form sits, not where its instant does, so it can
 * order between two real neighbours and slip past every ascending predicate
 * while denoting a different day than it appears to.
 *
 * The round-trip is the predicate rollover cannot fool: reconstruct the instant
 * from the fields and require it to render back to the identical string.
 */
function isActivityDate(value: string): boolean {
    if (!DATE_PATTERN.test(value)) return false
    const stamp = Date.UTC(
        Number(value.slice(0, 4)),
        Number(value.slice(5, 7)) - 1,
        Number(value.slice(8, 10)),
    )
    return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value
}

export interface ActivityCheckpoint {
    date: string
    day: number
}

export interface ActivityBlock {
    activityDay: number
    lastObservedDate: string
    log: ActivityCheckpoint[]
    floorDay: number
}

export type ActivityBlockState =
    | { status: "valid"; block: ActivityBlock }
    | { status: "absent" }
    | { status: "invalid"; reason: string }

export type ActivityAgeResolution =
    | { status: "resolved"; activityAge: number }
    | { status: "below-floor"; floorDate: string }
    | { status: "unresolved"; reason: string }

/** The UTC calendar date a snapshot key or instant belongs to. */
export function activityDateOf(key: string): string {
    return key.slice(0, 10)
}

export function utcDateOf(instant: Date): string {
    return instant.toISOString().slice(0, 10)
}

function isCheckpoint(value: unknown): value is ActivityCheckpoint {
    if (typeof value !== "object" || value === null) return false
    const record = value as Record<string, unknown>
    return (
        typeof record.date === "string" &&
        isActivityDate(record.date) &&
        typeof record.day === "number" &&
        Number.isSafeInteger(record.day) &&
        record.day > 0
    )
}

/**
 * Validate before using **any** value in the block — never trust it.
 *
 * This distinguishes the two failure shapes that matter. A genuine lost update
 * leaves a *stale but internally consistent* block, which validates, under-counts,
 * and defers expiry. A block whose `activityDay` disagrees with its own log tail
 * is *incoherent*, and must be rejected outright rather than trusted to produce a
 * safe answer by accident.
 */
export function validateActivityBlock(value: unknown, now: Date): ActivityBlockState {
    if (value === undefined || value === null) return { status: "absent" }
    if (typeof value !== "object" || Array.isArray(value)) {
        return { status: "invalid", reason: "activity block is not an object" }
    }
    const record = value as Record<string, unknown>

    if (!Number.isSafeInteger(record.activityDay) || (record.activityDay as number) <= 0) {
        return { status: "invalid", reason: "activityDay is not a positive safe integer" }
    }
    if (typeof record.lastObservedDate !== "string" || !isActivityDate(record.lastObservedDate)) {
        return { status: "invalid", reason: "lastObservedDate is not an ISO calendar date" }
    }
    if (!Number.isSafeInteger(record.floorDay) || (record.floorDay as number) <= 0) {
        return { status: "invalid", reason: "floorDay is not a positive safe integer" }
    }
    if (!Array.isArray(record.log) || record.log.length === 0) {
        return { status: "invalid", reason: "log is empty or not an array" }
    }
    for (const [index, entry] of record.log.entries()) {
        if (!isCheckpoint(entry)) {
            return { status: "invalid", reason: `log[${index}] is not a { date, day } checkpoint` }
        }
    }

    const log = record.log as ActivityCheckpoint[]
    for (let index = 1; index < log.length; index += 1) {
        if (!(log[index - 1].date < log[index].date)) {
            return {
                status: "invalid",
                reason: `log date is not strictly ascending at index ${index}`,
            }
        }
        if (!(log[index - 1].day < log[index].day)) {
            return {
                status: "invalid",
                reason: `log day is not strictly ascending at index ${index}`,
            }
        }
        // **Adjacent retained checkpoints increase by exactly one.** The writer
        // only ever appends `activityDay += 1` per distinct new date, and the
        // bound keeps a contiguous *suffix* of that run, so a gap between two
        // retained checkpoints is structurally impossible — no legitimately
        // produced block can be rejected here. Strict ascent alone does not
        // catch an interior jump, and the consequence is not cosmetic:
        // `activityAge = activityDay − dayAt(date)` reads the tail against an
        // older checkpoint, so a jump inflates the age of every generation at
        // or before it by the size of the jump, which is an arbitrarily large
        // activity age and therefore premature expiry. This goes one predicate
        // beyond C-34's list deliberately: it can only cause *more* retention,
        // and C-34's governing rule is "any violation ⇒ retain and report".
        if (log[index].day !== log[index - 1].day + 1) {
            return {
                status: "invalid",
                reason: `log day jumps from ${log[index - 1].day} to ${log[index].day} at index ${index}`,
            }
        }
    }

    const activityDay = record.activityDay as number
    const floorDay = record.floorDay as number
    const lastObservedDate = record.lastObservedDate
    const tail = log[log.length - 1]

    if (floorDay !== log[0].day) {
        return { status: "invalid", reason: "floorDay does not equal log[0].day" }
    }
    if (lastObservedDate !== tail.date) {
        return { status: "invalid", reason: "lastObservedDate does not equal log[last].date" }
    }
    if (tail.day !== activityDay) {
        return { status: "invalid", reason: "log tail day does not equal activityDay" }
    }
    if (lastObservedDate > utcDateOf(now)) {
        return { status: "invalid", reason: "lastObservedDate is in the future" }
    }

    return {
        status: "valid",
        block: { activityDay, lastObservedDate, floorDay, log: log.map((entry) => ({ ...entry })) },
    }
}

/**
 * Fold newly-observed active dates into the block. Only dates *newer* than
 * `lastObservedDate` are counted, once each, in ascending order — so a sweep
 * that re-observes the corpus cannot double-count, and a sweeper that has not
 * run for a week still counts every day that was active.
 */
export function foldActiveDates(
    current: ActivityBlock | null,
    observed: Iterable<string>,
    retainDays: number,
    /**
     * The oldest date any live generation may still need resolved. The bound is
     * specified as *"the checkpoints needed to resolve any live generation —
     * `retainDays` active days plus a margin"*, so the entry count is the
     * nominal target and this is the property it exists to serve. Without it a
     * generation older than the entry bound falls below the floor and becomes
     * permanently unexpirable — safe, but a retention leak rather than a policy.
     */
    retainThroughDate?: string,
): ActivityBlock | null {
    const base: ActivityBlock = current ?? {
        activityDay: 0,
        lastObservedDate: "",
        log: [],
        floorDay: 0,
    }
    const fresh = [...new Set(observed)]
        .filter((date) => isActivityDate(date) && date > base.lastObservedDate)
        .sort()

    const log = base.log.map((entry) => ({ ...entry }))
    let activityDay = base.activityDay
    for (const date of fresh) {
        activityDay += 1
        log.push({ date, day: activityDay })
    }
    if (log.length === 0) return null

    const bound = Math.max(1, Math.floor(retainDays) + ACTIVITY_LOG_MARGIN_DAYS)
    let start = Math.max(0, log.length - bound)
    if (retainThroughDate !== undefined && isActivityDate(retainThroughDate)) {
        // Keep the checkpoint that resolves `retainThroughDate` — the newest one
        // at or before it — and everything after.
        let needed = -1
        for (let index = 0; index < log.length; index += 1) {
            if (log[index].date <= retainThroughDate) needed = index
            else break
        }
        if (needed >= 0) start = Math.min(start, needed)
        else start = 0
    }
    const bounded = start > 0 ? log.slice(start) : log
    return {
        activityDay,
        lastObservedDate: bounded[bounded.length - 1].date,
        floorDay: bounded[0].day,
        log: bounded,
    }
}

/**
 * `activityAge = activityDay − dayAt(date(<lastKey>))`.
 *
 * A date below the oldest retained checkpoint is **unresolved** rather than
 * old; a date beyond `lastObservedDate` has not been folded in and is likewise
 * unresolved. Both retain and report.
 */
export function resolveActivityAge(block: ActivityBlock, date: string): ActivityAgeResolution {
    if (!isActivityDate(date)) {
        return { status: "unresolved", reason: `generation date is malformed: ${date}` }
    }
    if (date < block.log[0].date) {
        return { status: "below-floor", floorDate: block.log[0].date }
    }
    if (date > block.lastObservedDate) {
        return {
            status: "unresolved",
            reason: `generation date ${date} is newer than the observed activity tail ${block.lastObservedDate}`,
        }
    }
    let day: number | null = null
    for (const checkpoint of block.log) {
        if (checkpoint.date <= date) day = checkpoint.day
        else break
    }
    if (day === null) {
        return { status: "unresolved", reason: `no activity checkpoint at or before ${date}` }
    }
    return { status: "resolved", activityAge: block.activityDay - day }
}
