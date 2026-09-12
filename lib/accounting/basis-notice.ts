/**
 * CP-ctx-058 A4 / EP-12 — disclose unsupported counting ONCE, to the user who can act on it.
 *
 * ============================================================================================
 * THE THREE ACTS, AND WHY THEY ARE SEPARATE (plan EP-F)
 * ============================================================================================
 *
 *   SELECTION  `registry.selectPreferred` returns a counter and its admission status. It mints
 *              NOTHING: its input is provider/model/API identity only and the registry is
 *              process-shared, so it holds no session context and could not key a notice if it
 *              wanted to.
 *   CREATION   a session-scoped caller at an ingress turns that status into a pending record.
 *              The session arrives as EXPLICIT INVOCATION-SCOPED INPUT — never read from an
 *              implicit "current session", which CP A1 forbids outright.
 *   EMISSION   a surface that can actually reach the user hands the record to a channel. The
 *              binders hold `state`, `config`, `logger` and `messages` — NOT a UI client — so
 *              "emit from the binder" would produce a notice no user ever sees, which is exactly
 *              the `logger.warn`-only failure A4 names as insufficient.
 *
 * ============================================================================================
 * WHY THE LEDGER IS PROCESS-WIDE AND NOT ON SessionState
 * ============================================================================================
 *
 * Two independent reasons, and each alone is sufficient:
 *
 *  1. COALESCING CROSSES SESSIONS. A delegated burst gives every child its own `sessionId`, so a
 *     per-session ledger would satisfy its own key N times and multiply user attention by the
 *     number of subagents — the precise outcome A4 says to prevent.
 *  2. COMMAND-FIRST STATES ARE THROWN AWAY. `hooks.ts` deliberately does NOT add a command-built
 *     temporary state to the sessions Map, so anything recorded on it dies with the command. A
 *     ledger that forgets what it disclosed will disclose it again.
 *
 * ============================================================================================
 * WHAT THIS MODULE CAN AND CANNOT PROMISE ABOUT DELIVERY
 * ============================================================================================
 *
 * `sendIgnoredMessage` (`ui/notification.ts`) CATCHES its own transport error and logs it, then
 * resolves. Its `Promise<void>` is therefore NOT a delivery acknowledgment — awaiting it proves
 * only that an attempt was made. So a notice is marked ATTEMPTED, never CONFIRMED, and the key is
 * logged with the attempt so an operator can tell a silent success from a silent failure.
 *
 * The consequence is deliberate: ONE attempt per (root, model, status). Retrying on an
 * unobservable outcome would either duplicate a delivered notice or loop forever on a broken
 * channel, and neither is better than one honest attempt with a logged key.
 */

import type { OrdinaryCounterSelection } from "./ordinary-body-counter.js"

/**
 * What the user is being told, as a closed set.
 *
 * `unconfirmed-class-proxy` is deliberately separate from `unqualified`: a class proxy IS
 * counting with a real tokenizer of the right generation and is usually very close, while an
 * unqualified basis is a different tokenizer family entirely. Collapsing them would either
 * overstate the class proxy's error or understate the fallback's.
 */
export type BasisNoticeStatus = "unqualified" | "unavailable" | "unconfirmed-class-proxy"

export interface PendingBasisNotice {
    /** The user-facing session the notice is addressed to. */
    readonly ownerSessionId: string
    /**
     * FALSE when ancestry could not be established. The notice is then addressed to the session
     * that raised it and names that session explicitly — see `resolveOwnerSessionId`.
     */
    readonly ownerResolved: boolean
    readonly modelLabel: string
    readonly status: BasisNoticeStatus
    /** What is actually doing the counting, in the user's terms. */
    readonly basisLabel: string
    /** Every counting job observed before this record was emitted. */
    readonly jobs: string[]
    /** Sessions that contributed, preserved for diagnostics (A4). Includes the owner. */
    readonly contributingSessionIds: string[]
}

/**
 * Whether a selection warrants disclosure, and as what.
 *
 * QUIET CASES, each for its own reason:
 *
 *  - `exact` / `qualified-proxy` — the model IS supported. A qualified model continuing an old
 *    estimate until the next usable provider measurement is not an unsupported model, and A4
 *    says so explicitly. This is the legacy-HOLD quiet case.
 *  - `engine-not-prepared` — a LIFECYCLE state that a completed preparation resolves, not a
 *    defect. The registry's own type documents the distinction from `engine-unavailable`, and
 *    collapsing them here would teach a user to ignore the message that actually means the
 *    artifact is broken.
 */
export function noticeStatusFor(selection: OrdinaryCounterSelection): BasisNoticeStatus | null {
    if (selection.admission === "class-proxy") return "unconfirmed-class-proxy"
    if (selection.admission === "exact" || selection.admission === "qualified-proxy") return null
    switch (selection.fallbackCause) {
        case "engine-not-prepared":
            return null
        case "engine-unavailable":
            return "unavailable"
        case "registered-not-admitted":
        case "no-qualified-profile":
            return "unqualified"
        default:
            return selection.fallbackCause === null ? null : "unqualified"
    }
}

const keyOf = (ownerSessionId: string, modelLabel: string, status: BasisNoticeStatus): string =>
    `${ownerSessionId}\u0000${modelLabel}\u0000${status}`

interface LedgerEntry {
    record: PendingBasisNotice
    /** Set once an emission has been ATTEMPTED. Never means "the user saw it". */
    attempted: boolean
}

const ledger = new Map<string, LedgerEntry>()

/** Test seam. Production never calls this; the ledger is process-lifetime by design. */
export function resetBasisNoticeLedger(): void {
    ledger.clear()
    ownerCache.clear()
}

/**
 * Record a first actual use of a disclosable basis.
 *
 * Returns the record when THIS call created it, and `null` when the key was already known — in
 * which case the job and the contributing session are merged into the existing record, so a burst
 * that arrives before emission still reports every session that contributed.
 *
 * A later DIFFERENT status for the same model is a different key and therefore its own first-use
 * event, which is what A4 requires.
 */
export function recordBasisUse(args: {
    readonly ownerSessionId: string
    readonly ownerResolved: boolean
    readonly sessionId: string
    readonly modelLabel: string
    readonly status: BasisNoticeStatus
    readonly basisLabel: string
    readonly job: string
}): PendingBasisNotice | null {
    const key = keyOf(args.ownerSessionId, args.modelLabel, args.status)
    const existing = ledger.get(key)
    if (existing) {
        if (!existing.record.jobs.includes(args.job)) existing.record.jobs.push(args.job)
        if (!existing.record.contributingSessionIds.includes(args.sessionId)) {
            existing.record.contributingSessionIds.push(args.sessionId)
        }
        return null
    }
    const record: PendingBasisNotice = {
        ownerSessionId: args.ownerSessionId,
        ownerResolved: args.ownerResolved,
        modelLabel: args.modelLabel,
        status: args.status,
        basisLabel: args.basisLabel,
        jobs: [args.job],
        contributingSessionIds: [args.sessionId],
    }
    ledger.set(key, { record, attempted: false })
    return record
}

/**
 * Take every notice that has not yet been attempted, for the caller to send.
 *
 * DELIBERATELY NOT FILTERED BY OWNER. The channel is root-TARGETABLE — `sendIgnoredMessage` takes
 * the session id to address — so the session that raised a notice can deliver it to the owner's
 * thread directly. Filtering by owner would instead make a child's notice wait for the root's next
 * transform, which is an arbitrary delay in exchange for nothing. Dedupe already guarantees a
 * single creator per (root, model, status), so exactly one session ever holds a given record.
 *
 * Marked `attempted` BEFORE the caller sends, not after: the send cannot report success, so
 * marking on the result would either mark nothing (the sink resolves regardless) or invite a
 * retry loop on an outcome nobody can observe.
 */
export function takeUnattemptedBasisNotices(): PendingBasisNotice[] {
    const due: PendingBasisNotice[] = []
    for (const entry of ledger.values()) {
        if (entry.attempted) continue
        entry.attempted = true
        due.push(entry.record)
    }
    return due
}

const STATUS_SENTENCE: Record<BasisNoticeStatus, (basis: string) => string> = {
    unqualified: (basis) =>
        `ICM has no exact token counter for it yet, so it is estimating with ${basis}.`,
    unavailable: (basis) =>
        `ICM's token counter for it could not be loaded, so it is estimating with ${basis}.`,
    "unconfirmed-class-proxy": (basis) =>
        `ICM is counting it with ${basis}, which matches its model generation but has not been confirmed against this exact model.`,
}

/**
 * The user-facing text.
 *
 * Written for someone who does not hold this project's vocabulary: no "basis", no "admission",
 * no "declared fallback", no profile ids. It answers the three questions a user actually has —
 * which model, what is ICM doing instead, and what does that mean for the numbers I see.
 */
export function formatBasisNotice(record: PendingBasisNotice): string {
    const jobs =
        record.jobs.length === 1
            ? record.jobs[0]
            : `${record.jobs.slice(0, -1).join(", ")} and ${record.jobs[record.jobs.length - 1]}`
    const lines = [
        `▣ ICM | Token counts for ${record.modelLabel} are approximate.`,
        "",
        `${STATUS_SENTENCE[record.status](record.basisLabel)} This affects ${jobs}, so the sizes ICM reports may differ from the provider's own count. Your conversation is unaffected.`,
    ]
    // Only when it adds information: a burst from delegated sessions, or an unresolved owner.
    const others = record.contributingSessionIds.filter((id) => id !== record.ownerSessionId)
    if (others.length > 0) {
        lines.push("", `Also affects session${others.length === 1 ? "" : "s"}: ${others.join(", ")}`)
    }
    if (!record.ownerResolved) {
        lines.push(
            "",
            `(ICM could not determine which conversation owns session ${record.contributingSessionIds[0]}, so this notice is shown here.)`,
        )
    }
    return lines.join("\n")
}

const ownerCache = new Map<string, { ownerSessionId: string; resolved: boolean }>()

/** Depth bound: ancestry is a chain, and a cycle or a pathological depth must not hang a hook. */
const MAX_ANCESTRY_DEPTH = 16

/**
 * Resolve the USER-FACING owner of a session: the root of its ancestry.
 *
 * ⚠ A FAILED LOOKUP IS NOT PROOF OF ROOT OWNERSHIP. `isSubAgentSession` returns `false` on a
 * caught error, which conflates "this is a root session" with "I could not find out" — and
 * treating the second as the first would silently address a subagent's notice to the subagent's
 * own thread, where the user never sees it. So a failure yields `resolved: false`, the caller
 * emits in the session that raised it, and the notice NAMES the affected session rather than
 * claiming an ownership it could not establish.
 *
 * Cached process-wide: ancestry does not change for a live session, and the walk costs one host
 * call per level.
 */
export async function resolveOwnerSessionId(
    sessionId: string,
    getParentId: (id: string) => Promise<string | null | undefined>,
): Promise<{ ownerSessionId: string; resolved: boolean }> {
    const cached = ownerCache.get(sessionId)
    if (cached) return cached

    let current = sessionId
    let resolved = true
    const seen = new Set<string>([current])
    for (let depth = 0; depth < MAX_ANCESTRY_DEPTH; depth++) {
        let parent: string | null | undefined
        try {
            parent = await getParentId(current)
        } catch {
            // Unresolved — NOT "current is the root".
            resolved = false
            break
        }
        if (!parent) break // a genuine root: the host reported no parent.
        if (seen.has(parent)) {
            resolved = false // a cycle is a broken ancestry, not an answer.
            break
        }
        seen.add(parent)
        current = parent
    }

    const outcome = resolved
        ? { ownerSessionId: current, resolved: true }
        : { ownerSessionId: sessionId, resolved: false }
    ownerCache.set(sessionId, outcome)
    return outcome
}
