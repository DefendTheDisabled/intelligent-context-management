import { unlinkSync } from "node:fs"
import { open, stat } from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"
import {
    HEARTBEAT_SECONDS,
    MALFORMED_LOCK_GRACE_SECONDS,
    STALE_LOCK_MINUTES,
    SWEEP_LOCK_FILENAME,
} from "./constants"
import { isErrno } from "./path-confinement"
import { performGuardedRemoval } from "./removal"
import { loadSweepState } from "./sweep-state"
import type { Activation } from "../host/v2/activation"

/**
 * The sweep lock — an economy mechanism, and nothing more (§5.3.3, D-10, D-12).
 *
 * **The lock is not what keeps data safe.** §5.3.1's state machine is. Total
 * lock failure costs duplicated compression and a lost publication race, never
 * a deletion, because every deletion is gated on a verified archive rather than
 * on ownership. Read every residual below in that light.
 *
 * There is no nonce fencing and no PID liveness (F5). The four nonce rules were
 * conceded to be compare-then-act lease *narrowing*, and under D-16's frozen
 * candidate lists two concurrent sweepers produce generations with disjoint
 * membership, so there is no interleaving left for a fence to narrow. The PID
 * accelerator was gated on a `host` match, and `os.hostname()` is not a
 * namespace identifier — two containers can share one — so the gate never
 * established that a PID was meaningful in this namespace.
 *
 * `host` remains a **recorded diagnostic** in the owner record so a takeover can
 * name the prior owner (§5.3.3's schema). It is never compared, never hashed,
 * and never consulted by any decision.
 */

export type SweepPhase = "checking" | "archiving" | "expiring"

export interface LockOwnerRecord {
    activation?: string
    pid: number
    host: string
    startedAt: string
    heartbeatAt: string
    phase: SweepPhase
}

export interface LockHooks {
    /** CP-ctx-079: both contenders have read the same stale owner. */
    beforeStaleUnlink?: () => Promise<void> | void
    /** T-28: a peer completes a sweep between the pre-check and acquisition. */
    afterAcquire?: () => Promise<void> | void
    /** T-25: a competing takeover wins the post-unlink `wx` race. */
    afterStaleUnlink?: () => Promise<void> | void
    /** T-27: release's unlink fails. */
    beforeReleaseUnlink?: () => Promise<void> | void
}

export interface AcquireOptions {
    activation?: Activation
    logRoot: string
    sweepIntervalHours: number
    /**
     * CP-ctx-071: skip both spacing checks, (a) and (d), for an operator-requested
     * sweep. Exclusion is untouched: the lock still decides who sweeps.
     */
    ignoreDebounce?: boolean
    clock: () => Date
    hooks?: LockHooks
    scheduleHeartbeat?: boolean
    onFailure?: (message: string) => void
    onTakeover?: (prior: { pid: number; host: string }) => void
}

export interface HeldLock {
    readonly path: string
    readonly record: LockOwnerRecord
    readonly tookOverFrom: { pid: number; host: string } | null
    beat(phase?: SweepPhase): Promise<void>
    release(): Promise<void>
}

export type NotAcquiredReason =
    | "activation-closed"
    | "debounced-precheck"
    | "debounced-postacquire"
    | "held-by-live-owner"
    | "lost-takeover-race"
    | "malformed-within-grace"

export type AcquireResult =
    | { status: "acquired"; lock: HeldLock }
    | { status: "not-acquired"; reason: NotAcquiredReason }

export function sweepLockPath(logRoot: string): string {
    return join(logRoot, SWEEP_LOCK_FILENAME)
}

export type SweepLockObservation =
    | { kind: "absent" }
    /** Present but unparseable or unreadable: a sweep may be starting (`malformed-within-grace`). */
    | { kind: "unreadable"; reason: string }
    | ({ kind: "owner"; live: boolean } & LockOwnerRecord)

/**
 * CP-ctx-071: observe the sweep lock for a status report. Reading only; it decides
 * nothing. `live` uses the same heartbeat rule as acquisition, so "running" means
 * another start would be refused for the same reason. A lock that exists but cannot
 * be read is reported as such, never as absent (audit F5).
 */
export async function readSweepLockOwner(logRoot: string, now: Date): Promise<SweepLockObservation> {
    let raw: string
    try {
        const handle = await open(sweepLockPath(logRoot), "r")
        try {
            raw = (await handle.readFile()).toString("utf8")
        } finally {
            await handle.close()
        }
    } catch (error) {
        if (isErrno(error, "ENOENT")) return { kind: "absent" }
        return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) }
    }
    const owner = parseOwnerRecord(raw)
    if (owner === null) return { kind: "unreadable", reason: "the lock record does not parse" }
    const heartbeatAgeMinutes = (now.getTime() - Date.parse(owner.heartbeatAt)) / (60 * 1000)
    return { kind: "owner", ...owner, live: heartbeatAgeMinutes < STALE_LOCK_MINUTES }
}

/**
 * Best-effort synchronous release on `process.exit()`. Node's `exit` event
 * *does* fire on an explicit `process.exit()` (Revision 4 stated otherwise and
 * was wrong), though it permits only synchronous work — hence `unlinkSync`.
 * `beforeExit` does not fire in that case, and neither fires on fatal errors or
 * signals; ICM deliberately installs no `SIGINT`/`SIGTERM` handlers, because a
 * plugin must not hijack the host's signal lifecycle. Those residual cases are
 * covered by stale-lock takeover, not by release.
 */
const heldLockPaths = new Set<string>()
let exitReleaseRegistered = false

function registerExitRelease(): void {
    if (exitReleaseRegistered) return
    exitReleaseRegistered = true
    process.on("exit", () => {
        for (const path of heldLockPaths) {
            try {
                unlinkSync(path)
            } catch {
                // Best effort only: the lock goes stale on schedule.
            }
        }
    })
}

function parseOwnerRecord(raw: string): LockOwnerRecord | null {
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch {
        return null
    }
    if (typeof parsed !== "object" || parsed === null) return null
    const record = parsed as Record<string, unknown>
    if (
        typeof record.pid !== "number" ||
        typeof record.host !== "string" ||
        typeof record.heartbeatAt !== "string" ||
        Number.isNaN(Date.parse(record.heartbeatAt))
    ) {
        return null
    }
    return {
        pid: record.pid,
        host: record.host,
        ...(typeof record.activation === "string" ? { activation: record.activation } : {}),
        startedAt: typeof record.startedAt === "string" ? record.startedAt : record.heartbeatAt,
        heartbeatAt: record.heartbeatAt,
        phase: (record.phase as SweepPhase) ?? "checking",
    }
}

async function writeRecordThroughHandle(
    handle: FileHandle,
    record: LockOwnerRecord,
): Promise<void> {
    const bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8")
    await handle.truncate(0)
    await handle.write(bytes, 0, bytes.length, 0)
}

function withinInterval(lastCompletedAt: string | undefined, now: Date, hours: number): boolean {
    if (lastCompletedAt === undefined) return false
    const completed = Date.parse(lastCompletedAt)
    if (Number.isNaN(completed)) return false
    const elapsedHours = (now.getTime() - completed) / (60 * 60 * 1000)
    // A completion stamped in the future is not evidence of recency.
    return elapsedHours >= 0 && elapsedHours < hours
}

function createHeldLock(options: AcquireOptions, handle: FileHandle, record: LockOwnerRecord, prior: { pid: number; host: string } | null): HeldLock {
    const path = sweepLockPath(options.logRoot)
    if (!options.activation) {
        heldLockPaths.add(path)
        registerExitRelease()
    }

    let released = false
    let timer: NodeJS.Timeout | null = null

    const beat = async (phase?: SweepPhase): Promise<void> => {
        if (released) return
        if (phase !== undefined) record.phase = phase
        record.heartbeatAt = options.clock().toISOString()
        try {
            // Through the handle returned by the original `wx`, never by
            // re-opening the pathname: an owner that has been taken over then
            // writes only into its own orphaned inode, invisible to the
            // successor, instead of overwriting the successor's record.
            await writeRecordThroughHandle(handle, record)
        } catch (error) {
            options.onFailure?.(
                `sweep heartbeat write failed: ${error instanceof Error ? error.message : String(error)}`,
            )
        }
    }

    if (options.scheduleHeartbeat !== false) {
        timer = setInterval(() => void beat(), HEARTBEAT_SECONDS * 1000)
        timer.unref?.()
    }

    const lock: HeldLock = {
        path,
        record,
        tookOverFrom: prior,
        beat,
        async release(): Promise<void> {
            if (released) return
            released = true
            if (timer !== null) clearInterval(timer)
            if (!options.activation) heldLockPaths.delete(path)
            options.activation?.forgetLock(lock)
            try {
                await options.hooks?.beforeReleaseUnlink?.()
                await handle.close()
                const outcome = await performGuardedRemoval({
                    class: "lock",
                    logRoot: options.logRoot,
                })
                if (outcome.status === "refused") {
                    // Recorded once and not retried. The lock goes stale on
                    // schedule and the next process reclaims it: a delayed
                    // sweep, never a permanent one.
                    options.onFailure?.(`sweep lock release refused: ${outcome.reason}`)
                }
            } catch (error) {
                options.onFailure?.(
                    `sweep lock release failed: ${error instanceof Error ? error.message : String(error)}`,
                )
                try {
                    await handle.close()
                } catch {
                    // Already closed, or closing is what failed.
                }
            }
        },
    }
    options.activation?.ownLock(lock)
    return lock
}

async function createExclusive(path: string): Promise<FileHandle | "exists"> {
    try {
        // A single atomic create-exclusive syscall that succeeds only if the
        // path did not exist. `wx` is preferred over `mkdir` because it yields a
        // handle the owner record can be written through in the same operation,
        // and over `rename` because POSIX rename silently overwrites while
        // Windows fails — building exclusion on it is a portability trap.
        return await open(path, "wx")
    } catch (error) {
        if (isErrno(error, "EEXIST")) return "exists"
        // A permission denial, an antivirus or backup handle, or an I/O error
        // is not a licence to proceed unlocked.
        throw error
    }
}

export async function acquireSweepLock(options: AcquireOptions): Promise<AcquireResult> {
    if (options.activation?.closed) return { status: "not-acquired", reason: "activation-closed" }
    const path = sweepLockPath(options.logRoot)

    // (a) Cheap pre-check — an optimization that avoids lock churn on every
    // start. Explicitly NOT the decision.
    if (options.ignoreDebounce !== true) {
        const preState = await loadSweepState(options.logRoot)
        if (withinInterval(preState.lastCompletedAt, options.clock(), options.sweepIntervalHours)) {
            return { status: "not-acquired", reason: "debounced-precheck" }
        }
    }

    // (b) Acquire.
    let handle = await createExclusive(path)
    let prior: { pid: number; host: string } | null = null

    if (handle === "exists") {
        // (c) Read the lock and decide on the heartbeat alone.
        let raw: string | null = null
        try {
            const existing = await open(path, "r")
            try {
                raw = (await existing.readFile()).toString("utf8")
            } finally {
                await existing.close()
            }
        } catch (error) {
            if (!isErrno(error, "ENOENT")) throw error
        }

        const owner = raw === null ? null : parseOwnerRecord(raw)
        const now = options.clock().getTime()

        if (owner === null) {
            // The crash between `wx` and the owner-record write. Because a valid
            // owner writes its record immediately after `wx`, a lock that is both
            // unparseable and older than the grace is abandoned. Fail closed.
            let ageSeconds = 0
            try {
                const stats = await stat(path)
                ageSeconds = (now - stats.mtimeMs) / 1000
            } catch (error) {
                if (!isErrno(error, "ENOENT")) throw error
                ageSeconds = MALFORMED_LOCK_GRACE_SECONDS + 1
            }
            if (ageSeconds < MALFORMED_LOCK_GRACE_SECONDS) {
                return { status: "not-acquired", reason: "malformed-within-grace" }
            }
        } else {
            const heartbeatAgeMinutes = (now - Date.parse(owner.heartbeatAt)) / (60 * 1000)
            if (heartbeatAgeMinutes < STALE_LOCK_MINUTES) {
                return { status: "not-acquired", reason: "held-by-live-owner" }
            }
            prior = { pid: owner.pid, host: owner.host }
        }

        // Treat as abandoned: unlink and retry (b) exactly once. Losing the
        // retry is a normal outcome, not an error.
        await options.hooks?.beforeStaleUnlink?.()
        const removal = await performGuardedRemoval({ class: "lock", logRoot: options.logRoot })
        if (removal.status === "refused") {
            options.onFailure?.(`stale sweep lock could not be reclaimed: ${removal.reason}`)
            return { status: "not-acquired", reason: "lost-takeover-race" }
        }
        await options.hooks?.afterStaleUnlink?.()

        handle = await createExclusive(path)
        if (handle === "exists") {
            return { status: "not-acquired", reason: "lost-takeover-race" }
        }
        if (prior !== null) options.onTakeover?.(prior)
    }

    const startedAt = options.clock().toISOString()
    const record: LockOwnerRecord = {
        pid: process.pid,
        host: hostname(),
        ...(options.activation ? { activation: options.activation.token } : {}),
        startedAt,
        heartbeatAt: startedAt,
        phase: "checking",
    }
    await writeRecordThroughHandle(handle, record)

    const lock = createHeldLock(options, handle, record, prior)
    if (options.activation?.closed) {
        await lock.release()
        return { status: "not-acquired", reason: "activation-closed" }
    }
    await options.hooks?.afterAcquire?.()

    // (d) Authoritative debounce: another process may have completed a sweep
    // between (a) and (b). The post-acquisition check is the decision.
    if (options.ignoreDebounce !== true) {
        const postState = await loadSweepState(options.logRoot)
        if (withinInterval(postState.lastCompletedAt, options.clock(), options.sweepIntervalHours)) {
            await lock.release()
            return { status: "not-acquired", reason: "debounced-postacquire" }
        }
    }

    return { status: "acquired", lock }
}
