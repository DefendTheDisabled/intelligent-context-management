import { AsyncLocalStorage } from "node:async_hooks"

/**
 * CP-038 §2.14 / §4.17 — the per-session mutation lane, DD-61 `required` half ONLY.
 *
 * Two components, and the second exists because of the first:
 *
 *   1. **Persist-before-install, fail-closed** (ML-3's ordering). Independently forced by
 *      restart-stable undo, which the journals commit us to. It also closes a live defect:
 *      today every durable ICM mutation saves fire-and-forget
 *      (`saveSessionState(state, logger).catch(log)`), so a failed write is logged while
 *      live state keeps the change and diverges from disk permanently.
 *
 *   2. **A per-session exclusive critical section spanning the persist `await`** — required
 *      *because of* (1). Today the whole mutation is synchronous and therefore atomic
 *      against the event loop by construction. Persist-before-install converts it into a
 *      mutation spanning an `await` — `persistence.ts` has no synchronous write path — while
 *      ICM has no mutual-exclusion primitive over `SessionState`. Granting (1) without (2)
 *      is **strictly worse than granting neither**: the discriminating interleaving is one
 *      assistant message carrying `execute-management` *and* `Bash("icm-cmd promote …")`,
 *      where promote is not queue-gated and runs to completion inside the persist window.
 *
 *      G-07 — this paragraph used to say installation is "a whole-object reference swap",
 *      and that the install would then erase a concurrent grant "wholesale". Neither
 *      describes the real path: install mutates IN PLACE, pinned by an object-identity
 *      assertion across install (`tests/execute-persist-ordering.test.ts`), so a grant
 *      landing mid-window survives. A swap would also be unsound here — `index.ts` holds
 *      `sessions: Map<string, SessionState>` and `getState` returns that reference, which
 *      callers hold across awaits, so a swap would strand every holder. The swap is §14's
 *      HAZARD MODEL, not the mechanism; leaving it in the prose as the mechanism is exactly
 *      the misleading model the identity sharpening exists to prevent. What (2) buys against
 *      in-place install is ORDERING and wholeness, not rescue from a reference swap.
 *
 * DELIBERATELY NOT BUILT (DD-61 `unresolved pending evidence`): ML-1 admission/reservation,
 * ML-5's earlier-authored settlement barrier, ML-6 generation revalidation, ML-8 fork lock
 * ordering, ML-9 deletion tombstone. No reservation ledger type exists.
 *
 * ALSO NOT ROUTED, and recorded here because the list above is about ML-* clauses while this
 * is about a whole ENTRY POINT (F-8): §2.14's mutation-entry-point inventory assigns row 1 —
 * `prune` / `extract-distill` / `compress` **stage** — to "local lane; authored key", and no
 * staging tool calls `runLocalMutation`. Its only callers are `ipc-server.ts` (authority
 * commands) and `execute.ts` (the durable variant).
 *
 * That is an EXEMPTION, not an oversight, and it follows from the two components above:
 * staging performs no persist — QF-3 keeps the staged queue process-local — so (1) does not
 * apply, and (2) exists *because of* (1), so it does not apply either. A staged append is
 * synchronous and therefore atomic against the event loop by construction, which is the very
 * property the lane exists to restore for mutations that lost it by gaining an `await`.
 * Routing the append alone would be ceremony: it would serialize a write that is already
 * atomic while leaving the window below untouched.
 *
 * The residual, stated so the exemption is not read as "no hazard": `compress.ts` values
 * asynchronously BEFORE it stages, so a read-modify-write spans an `await`, and an
 * `execute-management` landing inside that window applies and clears the queue while the
 * compress goes on to stage an operation computed against pre-execute state. That is ML-6's
 * case — already excluded above — and closing it would mean holding the lane across the
 * valuation, i.e. performing the excluded work. It waits on the same evidence gate: a
 * reproduced concurrency failure.
 *
 * A consequence worth stating, because it is the honest limit of the required half: this
 * lane guarantees **exclusion and ordered persistence**, not **authored order**. Arrival
 * order governs. F-65 ("execute overtakes an earlier parallel mutator") therefore does not
 * arise here — under this half there is no authored-order guarantee to violate — and the
 * exclusive section keeps each mutation whole. ML-4's "compute outside the lane" is
 * likewise NOT adopted: computation runs inside the section, which DD-61 records as
 * sufficient and simpler for a consumer needing ordered persistence alone, and which is
 * what removes the need for ML-6's generation check.
 */

/** Sessions whose lane is held by the current async execution — the ML-7 re-entry guard. */
const heldSessions = new AsyncLocalStorage<ReadonlySet<string>>()

/** Per-session tail of the serialized chain. Never rejects; failures are absorbed. */
const laneTails = new Map<string, Promise<void>>()

/** Sessions whose install threw (F-79). Live state may be inconsistent with the sidecar. */
const poisonedLanes = new Map<string, unknown>()

/**
 * ML-7: "No promise may be awaited while holding the exclusive lane when resolving it
 * requires that lane." Re-entering the same session's lane from inside it can never be
 * satisfied — the predecessor is the caller — so it is refused rather than deadlocked.
 */
export class LaneReentrancyError extends Error {
    constructor(readonly sessionId: string) {
        super(
            `Re-entered the mutation lane for session ${sessionId} while already holding it. ` +
                `A lane-held section must not await work that itself needs the lane (ML-7).`,
        )
        this.name = "LaneReentrancyError"
    }
}

/**
 * F-79: the sidecar commit succeeded but the live swap threw, so live state may not match
 * what was persisted. The lane refuses further mutations until state is reloaded from the
 * authoritative sidecar, rather than letting the session continue on stale state.
 */
export class LaneInstallError extends Error {
    constructor(readonly sessionId: string, readonly cause: unknown) {
        super(
            `Installation threw after a successful persist for session ${sessionId}. ` +
                `Live state may diverge from the sidecar; reload before any further model request.`,
        )
        this.name = "LaneInstallError"
    }
}

export class LanePoisonedError extends Error {
    constructor(readonly sessionId: string, readonly cause: unknown) {
        super(`Mutation lane for session ${sessionId} is tombstoned after a failed installation.`)
        this.name = "LanePoisonedError"
    }
}

/**
 * Run `fn` in the session's exclusive critical section. Mutations on one session never
 * interleave; different sessions are independent.
 *
 * The re-entrancy and poison checks are SYNCHRONOUS — before the call joins the chain —
 * because a re-entrant call that queued itself would wait on a predecessor that is its own
 * caller, which is the deadlock the check exists to prevent.
 */
export function runExclusive<T>(sessionId: string, fn: () => Promise<T> | T): Promise<T> {
    const held = heldSessions.getStore()
    if (held?.has(sessionId)) return Promise.reject(new LaneReentrancyError(sessionId))

    if (poisonedLanes.has(sessionId)) {
        return Promise.reject(new LanePoisonedError(sessionId, poisonedLanes.get(sessionId)))
    }

    const predecessor = laneTails.get(sessionId) ?? Promise.resolve()

    const run = predecessor.then(() => {
        const outer = heldSessions.getStore()
        const nextHeld = new Set(outer ?? [])
        nextHeld.add(sessionId)
        return heldSessions.run(nextHeld, () => fn())
    })

    // The tail must never reject, or one failed mutation would poison every later caller's
    // wait. Failure is delivered to `run`'s own awaiter and absorbed here.
    laneTails.set(
        sessionId,
        run.then(
            () => undefined,
            () => undefined,
        ),
    )

    return run
}

export interface DurableMutation<C, R> {
    /**
     * All fallible work — candidate construction, computation, validation. Runs inside the
     * exclusive section (DD-61's simpler shape) and BEFORE persistence, so nothing that can
     * throw remains after the sidecar write.
     */
    prepare: () => Promise<C> | C
    /** Write the candidate durably. Must resolve before any live mutation happens. */
    persist: (candidate: C) => Promise<void>
    /**
     * ML-3's single no-throw live-state application. Anything that can fail belongs in
     * `prepare`; a throw here is F-79 and tombstones the lane.
     *
     * G-07 — "reference swap" removed: the real installer mutates the live `SessionState` IN
     * PLACE, and an object-identity assertion across install pins that. ML-3's substance is
     * ordering (persist precedes any live write) and a no-throw application; the swap is the
     * hazard §14 models, not the mechanism ICM uses.
     */
    install: (candidate: C) => R
}

/**
 * ML-3 durable candidate mutation: prepare → **persist → install**, all inside one
 * exclusive section.
 *
 * Persistence failure installs NOTHING and leaves live state untouched — the fail-closed
 * property that replaces today's fire-and-forget divergence.
 */
export function runDurableMutation<C, R>(sessionId: string, mutation: DurableMutation<C, R>): Promise<R> {
    return runExclusive(sessionId, async () => {
        const candidate = await mutation.prepare()
        await mutation.persist(candidate)
        try {
            return mutation.install(candidate)
        } catch (cause) {
            poisonedLanes.set(sessionId, cause)
            throw new LaneInstallError(sessionId, cause)
        }
    })
}

/**
 * ML-2 local mutation: exclusive and ordered, but with no sidecar write. Process-local
 * state (staged queue, promotion grants, derived caches) uses the lane for serialization
 * without being persisted — QF-3's split is about persistence, not about bypassing
 * serialization.
 */
export function runLocalMutation<T>(sessionId: string, fn: () => Promise<T> | T): Promise<T> {
    return runExclusive(sessionId, fn)
}

/** True while the given session's lane is held by the current async execution. */
export function isLaneHeld(sessionId: string): boolean {
    return heldSessions.getStore()?.has(sessionId) === true
}

export function isLanePoisoned(sessionId: string): boolean {
    return poisonedLanes.has(sessionId)
}

/**
 * Clear the tombstone after live state has been reloaded from the authoritative sidecar.
 *
 * OBLIGATION DISCHARGED — F-79 recovery is wired. ML-3 requires that an unexpected
 * installation exception "tombstones the lane and aborts model work until live state reloads
 * from the authoritative sidecar". The tombstone half is implemented above; the RELOAD half
 * landed with the persistence sub-wave, and `hooks.ts` now calls it — `isLanePoisoned` gates
 * a `restoreFromPersistence` + `clearStagedOps` + `clearLanePoison` sequence, sited in the
 * transform because that is the last point before a request is built, so no model request is
 * ever constructed from state known to diverge.
 *
 * The tombstone clears ONLY on a successful reload; a failed reload leaves the lane poisoned
 * and every later mutation keeps failing closed. That remains the safe direction, but it is
 * now the fallback rather than the standing condition.
 */
export function clearLanePoison(sessionId: string): void {
    poisonedLanes.delete(sessionId)
}

/** Drop a retired session's lane bookkeeping. Does not wait for in-flight work. */
export function retireLane(sessionId: string): void {
    laneTails.delete(sessionId)
    poisonedLanes.delete(sessionId)
}

/** Test-only: reset all lane state between cases. */
export function __resetLanesForTests(): void {
    laneTails.clear()
    poisonedLanes.clear()
}
