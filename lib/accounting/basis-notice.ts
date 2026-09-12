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

/**
 * CP-ctx-058 L4 fix — ACTUAL USE, recorded where counting actually happens.
 *
 * A4 says the notice discloses first **actual use**, and the first implementation triggered on
 * SELECTION instead: a transform with accounting and overflow disabled, no tool outputs and zero
 * calls through the selected counter still announced "ICM is counting…". Selecting a counter is
 * not using one, and telling a user their counts are approximate when nothing was counted is a
 * false statement about their session.
 *
 * Marked by profile id rather than by session: the claim being gated is "this counter did
 * arithmetic", which is a property of the counter, and the session is already carried by the
 * ledger key. Process-lifetime for the same reason the ledger is — a command-built temporary state
 * is discarded, and a notice must not be re-armed by that.
 */
/**
 * ⚠ THE SCOPE IS PASSED IN, and that is the whole correction (R3).
 *
 * This was a module-level `Set<string>` of profile ids. Profiles are process-wide objects, so the
 * set answered "has anyone ever counted with this profile" while the disclosure asks "is this
 * basis doing THIS session's arithmetic" — and after one session counted with o200k, an otherwise
 * identical zero-count session announced. The evidence must be scoped to the session it describes.
 *
 * The notice LEDGER above stays process-wide, and that is not an inconsistency: coalescing is
 * cross-session by definition, while use evidence is per-session by definition. Two objects,
 * two lifetimes, because they answer two different questions.
 */
export function markCounterUsed(scope: Set<string>, profileId: string): void {
    scope.add(profileId)
}

export function hasCounterBeenUsed(scope: Set<string> | undefined, profileId: string): boolean {
    return scope?.has(profileId) ?? false
}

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
    // No use-evidence to clear: it lives on each SessionState now (R3), so it is discarded with
    // the session rather than needing a reset seam here.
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

/**
 * CP-ctx-058 L4 fix — read a parent id from an SDK session-get result, or THROW.
 *
 * Extracted and exported so the rule is testable at its own level rather than only through a hook.
 *
 * THE SDK REPORTS A 404 BY RETURNING `{ error }`, NOT BY THROWING. The original call site did
 * `(result?.data ?? result)?.parentID ?? null`, which turns that tuple into a clean `null` — and a
 * `null` parent is the host positively saying "this session has no parent", i.e. a genuine root.
 * So a failed lookup silently claimed root ownership and suppressed the unresolved warning: the
 * same conflation `isSubAgentSession` makes, reintroduced one layer down.
 *
 * Throwing routes it to the caught-error path, where it belongs: unresolved.
 */
export function parentIdFromSessionGet(result: any, sessionId: string): string | null {
    if (result?.error) throw new Error(`session lookup failed for ${sessionId}`)
    const data = result?.data ?? result
    if (!data) throw new Error(`session lookup returned no data for ${sessionId}`)
    return data.parentID ?? null
}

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

    // CP-ctx-058 L4 fix — RESOLUTION IS EARNED BY SEEING A ROOT, NOT ASSUMED UNTIL DISPROVED.
    //
    // This previously started `resolved = true` and flipped it only on a caught error or a cycle.
    // Exhausting the depth bound therefore exited the loop NORMALLY and reported the deepest
    // ancestor reached as the owner — claiming a root had been found when the walk had simply run
    // out of budget partway up a longer chain. That is the same shape as the other two failures
    // this landing fixed (a caught error, and an SDK error tuple): an unestablished answer wearing
    // the costume of an established one. Only `!parent` — the host positively reporting no parent
    // — is evidence of a root, so only that sets the flag.
    let current = sessionId
    let reachedRoot = false
    const seen = new Set<string>([current])
    for (let depth = 0; depth < MAX_ANCESTRY_DEPTH; depth++) {
        let parent: string | null | undefined
        try {
            parent = await getParentId(current)
        } catch {
            break // unresolved - NOT "current is the root".
        }
        if (!parent) {
            reachedRoot = true // the host positively reported no parent.
            break
        }
        if (seen.has(parent)) break // a cycle is a broken ancestry, not an answer.
        seen.add(parent)
        current = parent
    }

    const outcome = reachedRoot
        ? { ownerSessionId: current, resolved: true }
        : { ownerSessionId: sessionId, resolved: false }
    ownerCache.set(sessionId, outcome)
    return outcome
}
