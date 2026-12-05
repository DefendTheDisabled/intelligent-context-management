import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { loadIcmV2State } from "./loaded-state"
import { captureHandoverRefusal, ICM_NOT_MANAGING, tenureChanged, tenureStartOf } from "./handover"
import { ICM_HOOK_BUDGETS, type View } from "./owner-contract"
import { encodeIcmV2State, decodeIcmV2State, type EncodedIcmV2State, type IcmV2State } from "./state"
import { stableCanonicalJson } from "../../state/fingerprints"
import type { RecordCore, CoreResult as CommitResult } from "./records/types"
import { accountingDelta, admittedAccountingCorrection } from "./accounting-facts"
import { IcmV2Superseded } from "./superseded"

export interface IcmV2Application {
    dispatched: boolean
    readonly running: boolean
    /** Settles when this application stops running: it suspends or finishes. */
    readonly stopped: Promise<void>
    check(): void
    suspend(): void
    resume(): void
    finish(reason?: string): void
}
const applications = new WeakMap<object, Map<string, IcmV2Application>>()
const applyingEntries = new WeakMap<object, IcmV2Application>()
export class IcmV2ReadinessDeclined extends Error {}
/** A row capture declined behind ICM's own application BEFORE it spent any of the row's policy: the
 * driver defers the capture, as past its wait bound, instead of consuming the row (F4). */
export class IcmV2CaptureDeferred extends IcmV2ReadinessDeclined {}
const pendingApplications = (context: object | undefined, sessionID: string, entry?: object) =>
    [entry && applyingEntries.get(entry), context && applications.get(context)?.get(sessionID)]
        .filter((pending): pending is IcmV2Application => !!pending)
/** `admitSuspended` lets a reader proceed past a SUSPENDED application (a write awaiting settle), as
 * v1's staging and transform proceed under a tombstoned lane; a running one still declines it. */
export function assertIcmReady(context: object, sessionID: string, entry?: object, admitSuspended = false): void {
    if (pendingApplications(context, sessionID, entry).some((pending) => pending.running || !admitSuspended))
        throw new IcmV2ReadinessDeclined("ICM application settlement is pending; this contribution was declined before publication")
}
/** O1 review F1: a revert's notice-receipt decision still reading its rows. Hooks and tools wait for it
 * exactly as for a running application, so no preparation spends notice cadence the decision may re-arm.
 * Waiting only: it declines no commit (assertIcmReady does not see it). */
const receiptDecisions = new WeakMap<object, Pick<IcmV2Application, "running" | "stopped">>()
export function holdIcmReceiptDecision(entry: object): () => void {
    let running = true, done!: () => void
    const hold = { get running() { return running }, stopped: new Promise<void>((resolve) => { done = resolve }) }
    receiptDecisions.set(entry, hold)
    return () => {
        running = false
        if (receiptDecisions.get(entry) === hold) receiptDecisions.delete(entry)
        done()
    }
}
/** Review F1-R1/F2: a row capture that awaited across the start of a receipt decision settles it before
 * spending the policy that decision may re-arm, as the synchronous seq decision is already applied by
 * then: after each capture await that precedes such a mutation (observation, driver-services reconcile
 * before the phase applier, request-driver before injection). Undefined, with no await, when none is
 * held: ordinary ordering is unchanged. Unbounded, since the decision releases after its own bounded read. */
export function settleIcmReceiptDecision(entry: object | undefined): Promise<void> | undefined {
    if (!entry || !receiptDecisions.get(entry)?.running) return undefined
    return (async () => {
        for (let held = receiptDecisions.get(entry); held?.running; held = receiptDecisions.get(entry)) await held.stopped
    })()
}
const pendingWaits = (context: object | undefined, sessionID: string, entry: object | undefined) => {
    const decision = entry && receiptDecisions.get(entry)
    const pending: Pick<IcmV2Application, "running" | "stopped">[] = pendingApplications(context, sessionID, entry)
    return decision ? [...pending, decision] : pending
}
/** Whether this session's own ICM application (or a revert's receipt decision) is running now: callers
 * wait only then, so an ordinary request keeps its synchronous ordering. */
export const icmApplicationRunning = (context: object | undefined, sessionID: string, entry: object | undefined) =>
    pendingWaits(context, sessionID, entry).some((pending) => pending.running)
/** A hook waits behind ICM's own running application for at most this share of its Core budget,
 * leaving the rest for its own work: the wait must never itself cost Core's timeout. */
export const ICM_HOOK_WAIT_SHARE = 0.5
/** When each owner hook began, by the Core input object it received. The request driver hands that same
 * object to accounting, so a wait taken there shares the hook's one waiting share with the owner's wait on a
 * running application instead of adding a second (ordpath2 survival). */
const hookStarts = new WeakMap<object, number>()
export function markIcmHookStart(input: object, started: number): void { hookStarts.set(input, started) }
/** What is left of a hook's waiting share since it began; an input no owner hook marked starts now. */
export function icmHookWaitRemaining(hook: keyof typeof ICM_HOOK_BUDGETS, input: object, now = performance.now()): number {
    return ICM_HOOK_BUDGETS[hook] * ICM_HOOK_WAIT_SHARE - (now - (hookStarts.get(input) ?? now))
}
/** Waits at most `ms` for `settling`; true when it settled (either way) in time. */
export async function settledWithin(settling: Promise<unknown>, ms: number): Promise<boolean> {
    if (!(ms > 0)) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<boolean>((done) => { timer = setTimeout(done, ms, false) })
    try { return await Promise.race([settling.then(() => true, () => true), expired]) }
    finally { clearTimeout(timer) }
}
/** The context hook holds its request and Core sets it no budget, so a deadlock must not hang it: past
 * Core's longest ICM budget (lifecycle's 1 s), the row's capture is deferred to a management tool. */
export const ICM_CAPTURE_WAIT_MS = 1000
/**
 * Wait, at most `ms`, for this session's RUNNING ICM application to stop: v1 ran every tool and
 * transform after the lane's application, and a v2 one can still run after a late hook. A revert's
 * receipt decision counts as running here (review F1). True when none runs (absent, finished or
 * suspended); false when one still runs at the bound.
 */
export async function awaitIcmApplication(context: object | undefined, sessionID: string, entry: object | undefined, ms = Infinity): Promise<boolean> {
    const deadline = performance.now() + ms
    for (;;) {
        const running = pendingWaits(context, sessionID, entry).find((pending) => pending.running)
        if (!running) return true
        const left = deadline - performance.now()
        if (!(left > 0)) return false
        let timer: ReturnType<typeof setTimeout> | undefined
        const expired = new Promise<boolean>((done) => { if (left !== Infinity) timer = setTimeout(done, left, true) })
        const late = await Promise.race([running.stopped.then(() => false), expired])
        if (timer !== undefined) clearTimeout(timer)
        if (late) return !pendingWaits(context, sessionID, entry).some((pending) => pending.running)
    }
}
/** Applications begun or resumed per owner entry. One can begin and stop between two looks at `running`, so a
 * waiter that retries work an application declined counts these as its progress evidence (review F11). */
const begun = new WeakMap<object, number>()
export const icmApplicationsBegun = (entry: object) => begun.get(entry) ?? 0
export function beginIcmApplication(context: object, sessionID: string, entry: object, recover = false): IcmV2Application {
    const pending = applyingEntries.get(entry) ?? applications.get(context)?.get(sessionID)
    if (recover && pending && !pending.running) { pending.resume(); begun.set(entry, icmApplicationsBegun(entry) + 1); return pending }
    assertIcmReady(context, sessionID, entry)
    const active = applications.get(context) ?? new Map<string, IcmV2Application>()
    let running = true, revoked: string | undefined, stop!: () => void
    let stopped = new Promise<void>((done) => { stop = done })
    const halt = () => { running = false; stop() }
    const operation: IcmV2Application = {
        dispatched: false,
        get running() { return running },
        get stopped() { return stopped },
        check() { if (active.get(sessionID) !== operation || applyingEntries.get(entry) !== operation)
            throw new Error(revoked ?? "ICM application lost its session authority") },
        suspend() { operation.check(); halt() },
        resume() { operation.check(); running = true; stopped = new Promise<void>((done) => { stop = done }) },
        finish(reason) { revoked ??= reason
            if (active.get(sessionID) === operation) active.delete(sessionID)
            if (applyingEntries.get(entry) === operation) applyingEntries.delete(entry)
            halt() },
    }
    applications.set(context, active); active.set(sessionID, operation); applyingEntries.set(entry, operation)
    begun.set(entry, icmApplicationsBegun(entry) + 1)
    return operation
}
export const icmApplication = (entry: object) => applyingEntries.get(entry)
export function releaseIcmApplication(context: object, sessionID: string, entry?: object, reason?: string): void {
    ((entry && applyingEntries.get(entry)) || applications.get(context)?.get(sessionID))?.finish(reason)
}

/**
 * C-9 / §2.12–§2.14: tool-shell authority commands name their invoking call;
 * user !-shell commands and /icm use operator; preRender/repair use preparation.
 * Core validates and binds the author. Import has a separate, record-bearing path.
 */
export type IcmV2StateAuthor =
    | { readonly kind: "tool-call"; readonly messageID: SessionMessage.ID; readonly callID: string }
    | { readonly kind: "operator" }
    | { readonly kind: "preparation" }

/** The narrow, state-only subset of Core's CommitInput, not a second Core API. */
export interface IcmV2StateCommitInput {
    readonly base: number
    readonly author: IcmV2StateAuthor
    readonly records: readonly []
    readonly state: EncodedIcmV2State
    /** C-7 R-6: corrected whole-view valuation after Core normalization. */
    readonly delta?: unknown
}

/** Use the context bound to this activation's plugin identity (§2.3). */
export interface IcmV2StateCommitter<Result> {
    commit(sessionID: Session.ID, input: IcmV2StateCommitInput): Promise<Result>
}

/** Shared by state-only and compiler-batch writes; normalization belongs to load. */
export function encodeIcmV2StateForSession(
    sessionID: Session.ID,
    state: IcmV2State,
): EncodedIcmV2State {
    return encodeIcmV2State({
        ...state,
        writerSessionID: sessionID,
        // Never turn an unnormalized foreign label datum into local proof.
        ...(state.writerSessionID === sessionID
            ? {}
            : { labelTemplateBase: null, labelTemplateHash: null }),
    })
}

/**
 * One whole-batch CAS. Return Core's result unchanged, including every rejection;
 * never refresh base, retry, install local state or add presentation records.
 * Loaded state is already normalized and writer-stamped. A record-bearing compiler
 * batch encodes that state in the same batch instead. Neither writer normalizes again.
 */
export async function commitIcmV2State<Result>(
    context: IcmV2StateCommitter<Result>,
    sessionID: Session.ID,
    input: {
        readonly base: number
        readonly author: IcmV2StateAuthor
        readonly state: IcmV2State
        readonly delta?: unknown
    },
    operation?: IcmV2Application,
): Promise<Result> {
    if (operation) operation.check()
    else assertIcmReady(context, sessionID)
    const batch: IcmV2StateCommitInput = {
        base: input.base,
        author: input.author,
        records: [],
        state: encodeIcmV2StateForSession(sessionID, input.state),
        ...(input.delta === undefined ? {} : { delta: input.delta }),
    }
    if (operation) { operation.check(); operation.dispatched = true }
    return context.commit(sessionID, batch)
}

/** What a rebased write needs from Core: the commit, plus the raw read and bodies the
 * single K-8 load path uses. A plugin-bound `ContextDomain` satisfies it. */
export type IcmV2StateWriter = Pick<RecordCore, "view" | "bodies"> & IcmV2StateCommitter<CommitResult>

/** The fresh state a rebase recomputes against: one raw `boundary: "latest"` read, put
 * through the single K-8 load path (decoded, normalized, stamped with this session). */
export interface IcmV2FreshState {
    readonly view: View
    readonly state: IcmV2State
    /** A completed compaction's reset is owed; `state` already carries its K-8 effects. */
    readonly resetOwed: boolean
}

export interface IcmV2RebasedWriteInput {
    /** The revision of the read the first attempt was composed from, or the `revision` that
     * an earlier accepted write returned. Never the revision Core sent at load. */
    readonly base: number
    /** CP-ctx-103 R5: the tenure (`tenureStartOf`) of the read the first attempt was composed from, which the caller
     * has already admitted as its own lifetime's. A lost compare-and-set whose fresh read reports another tenure writes
     * nothing (`superseded`). A tenure, never `base`: a fork child's revisions restart below its inherited tenure.
     * Every writer in lib passes it; only a test's direct call leaves it out, and is then not checked. */
    readonly tenure?: number | null
    readonly author: IcmV2StateAuthor
    readonly state: IcmV2State
    /** Valuation of the FIRST attempt; it describes that view, so a rebase does not carry it. */
    readonly delta?: unknown
    /** Only the compaction reaction applies a reset. Everyone else leaves it false (default),
     * and a rebase that finds one owed is dropped: committing the owed state would advance
     * the durable marker without the local policy reset that must accompany it. */
    readonly ownsReset?: boolean
    /** The caller's entry/lifetime authority; checked immediately before either CAS. */
    readonly check?: () => void
    /** Private admission for the initial application/its correction, not delta metadata. */
    readonly operation?: IcmV2Application
    /** The actual receipt, never synthesized from an inferred revision. */
    readonly accepted?: (result: Extract<CommitResult, { ok: true }>, state: IcmV2State, delta: unknown, base: number) => void
    /** Called at most once, only after a lost compare-and-set, with fresh normalized K-8.
     * Recompute ONLY the slots this writer owns on `fresh.state` and return it (or a
     * replacement); every other slot already holds its newer writer's value, and copying a
     * slot out of the first attempt would overwrite it. Return null when the fresh state
     * already holds this writer's intent or the intent no longer applies. */
    readonly rebase: (fresh: IcmV2FreshState) => IcmV2State | IcmV2RevaluedState | null | Promise<IcmV2State | IcmV2RevaluedState | null>
}

/** Only a new valuation may attach a delta to a rebased state. Ordinary owned-slot
 * callbacks return state alone and continue to drop the first attempt's delta. */
export interface IcmV2RevaluedState { readonly state: IcmV2State; readonly delta: unknown }

export type IcmV2RebasedWrite =
    /** Core accepted the write. `revision` is the revision Core returned: the next CAS base. */
    | {
          readonly status: "committed"
          readonly revision: number
          readonly state: IcmV2State
          readonly rebased: boolean
      }
    /** Nothing was written and nothing is owed: `rebase` declined, or a compaction reset is
     * owed to its own reaction. `revision` is the fresh read's. */
    | { readonly status: "unchanged"; readonly revision: number; readonly rebased: true }
    /** CP-ctx-103 R5: another tenure began after this writer composed. Nothing was written, the writer's lifetime is
     * set aside, and no revision is offered: the new head is not this lifetime's to pair with its own state. */
    | { readonly status: "superseded"; readonly rebased: true }
    /** Core refused: not a lost compare-and-set, or the single rebase lost it again. */
    | {
          readonly status: "rejected"
          readonly result: Extract<CommitResult, { readonly ok: false }>
          readonly rebased: boolean
      }

/**
 * State-only K-8 write with ONE owned-slot rebase on a lost compare-and-set. It wraps
 * `commitIcmV2State`, whose single-attempt contract is unchanged, and adds no lock, loop,
 * cache or lease: a first attempt, and only if Core answers `stale-base` and nothing else,
 * one fresh read, `rebase`, and one more attempt. A second refusal is final: nothing is
 * installed anywhere, and the writer drops the write and recomposes at its next row.
 *
 * A state-only commit moves Core's revision R to the returned R' and leaves presentation alone.
 * Revisions are durable event sequence numbers; the advance need not be numeric +1.
 * `prepared.revision` and a reading's binding stay R, as sent at load. Use the returned
 * `revision` as the next base, never R, and install the committed `state` and that
 * revision in the same synchronous step.
 *
 * Per-row context writer, behind one call site:
 * ```ts
 * const view = await context.view(sessionID, { presented: false, boundary: "latest" })
 * const { state, resetOwed } = await loadIcmV2State(context, sessionID, view) // the load path
 * if (resetOwed) return // the compaction reaction applies it first; recompose at the next row
 * const anchor = accumulationAnchorFor(policy, figure) // the zeroing's token anchor, or null
 * const epoch = state.checkpointEpoch + 1
 * state.checkpointEpoch = epoch
 * state.accumulationAnchor = anchor // only the slots this writer owns
 * const out = await commitIcmV2StateRebased(context, sessionID, {
 *     base: view.revision,
 *     author: { kind: "preparation" },
 *     state,
 *     rebase: ({ state: fresh }) => {
 *         if (fresh.checkpointEpoch >= epoch) return null // already recorded
 *         fresh.checkpointEpoch = epoch
 *         fresh.accumulationAnchor = anchor
 *         return fresh
 *     },
 * })
 * if (out.status === "committed") {
 *     entry.ownerState = out.state
 *     entry.latestViewRevision = Math.max(entry.latestViewRevision ?? 0, out.revision)
 * } // any other status: nothing was installed
 * ```
 */
export async function commitIcmV2StateRebased(
    context: IcmV2StateWriter,
    sessionID: Session.ID,
    write: IcmV2RebasedWriteInput,
): Promise<IcmV2RebasedWrite> {
    const attempt = (base: number, state: IcmV2State, delta?: unknown) => {
        write.check?.()
        return commitIcmV2State(context, sessionID, { base, author: write.author, state, delta }, write.operation)
    }
    // CP-ctx-103 R5 (review r4 item 2): the lifetime this writer works for, taken before any I/O, in the same synchronous
    // run as the first attempt's `check`; a refusal found after the reads below never sets aside a successor.
    const refuse = captureHandoverRefusal(context, sessionID, true)
    const first = await attempt(write.base, write.state, write.delta)
    if (first.ok) {
        write.accepted?.(first, write.state, write.delta, write.base)
        return { status: "committed", revision: first.revision, state: write.state, rebased: false }
    }
    // Only a lost compare-and-set is rebased; any other refusal is Core's verdict on the write.
    if (!first.rejected.length || first.rejected.some((item) => item.code !== "stale-base"))
        return { status: "rejected", result: first, rebased: false }
    const view = await context.view(sessionID, { presented: false, boundary: "latest" })
    // CP-ctx-103 R5 (review F2; r4 items 1, 2): another tenure, ICM's own retake included, makes the writer an earlier
    // lifetime's: set it aside and write nothing. A fork child keeps its parent's tenure and rebases as before. A writer
    // given no tenure (a test's direct call) is not checked; a cold writer (no entry yet) parks nothing. Another
    // owner's state is refused by the load.
    if (write.tenure !== undefined && tenureChanged(view, write.tenure)) {
        refuse?.()
        return { status: "superseded", rebased: true }
    }
    const fresh = await loadIcmV2State(context, sessionID, view, !!write.operation)
    if (fresh.normalizations.length && !write.operation)
        throw new IcmV2ReadinessDeclined("ICM normalization must settle before rebasing another state writer")
    if (fresh.resetOwed && !write.ownsReset)
        return { status: "unchanged", revision: view.revision, rebased: true }
    const next = await write.rebase({ view, state: fresh.state, resetOwed: fresh.resetOwed })
    if (next === null) return { status: "unchanged", revision: view.revision, rebased: true }
    const repriced = "state" in next
    const nextState = repriced ? next.state : next
    const nextDelta = repriced ? next.delta : undefined
    const second = await attempt(view.revision, nextState, nextDelta)
    if (second.ok) write.accepted?.(second, nextState, nextDelta, view.revision)
    return second.ok
        ? { status: "committed", revision: second.revision, state: nextState, rebased: true }
        : { status: "rejected", result: second, rebased: true }
}

export class IcmV2NormalizationRefused extends Error {
    constructor(readonly result: Extract<CommitResult, { ok: false }>) {
        super(`ICM normalization correction was rejected: ${JSON.stringify(result.rejected)}`)
    }
}

/** One R81 state-only correction path for explicit apply, floor acceptance and cold
 * restoration. A stale CAS reprices BOTH operands through the common writer. A lost
 * receipt is recovered from Core's durable correction, not treated as a failed write. */
export async function settleIcmV2Normalization<Value extends IcmV2RevaluedState>(
    context: IcmV2StateWriter, sessionID: Session.ID,
    input: { view: View; base?: number; revision: number; author: IcmV2StateAuthor; operation: IcmV2Application; ownsReset?: boolean;
        revalue(view: View, revision: number): Promise<Value> },
): Promise<{ value: Value; revision: number; head: number; base: number; receipt?: Extract<CommitResult, { ok: true }> }> {
    const { operation, revision, author } = input
    operation.check()
    const revalue = async (view: View) => {
        const value = await input.revalue(view, revision)
        const original = accountingDelta(view.commits.find((commit) => commit.revision === revision)?.delta)
        if (!original || !admittedAccountingCorrection(original, value.delta))
            throw new Error("ICM correction does not cover its original arithmetic, reading scopes and AP transitions")
        return value
    }
    let value = await revalue(input.view), base = input.base ?? input.view.revision
    const delta = () => ({ correctsRevision: revision, value: value.delta })
    const proof = (view: View) => view.commits.findLast((commit) => {
        const d = commit.delta as { correctsRevision?: unknown; value?: unknown } | undefined
        return !commit.deltaStale && d?.correctsRevision === revision &&
            commit.authorKind === author.kind && (author.kind !== "tool-call" || commit.authorMessageID === author.messageID) &&
            !view.records.some((record) => record.createdSeq === commit.revision) &&
            stableCanonicalJson(JSON.parse(JSON.stringify(d.value))) === stableCanonicalJson(JSON.parse(JSON.stringify(value.delta)))
    })
    // CP-ctx-103 A2 (review r6 finding 3): the one recovery decision, for a stale base and a lost acknowledgment alike.
    // A correction is recovered or rebased only in the owner, enrollment and tenure of the view that composed it;
    // otherwise the batch stops, and the lifetime now current works out for itself what is still owed.
    const sameLifetime = (view: View) => view.owner === input.view.owner && view.enrolledSeq === input.view.enrolledSeq &&
        !tenureChanged(view, tenureStartOf(input.view))
    const recovered = (view: View) => {
        if (!sameLifetime(view)) return undefined
        const found = proof(view)
        if (!found || !view.state) return
        const state = decodeIcmV2State(view.state)
        if (state.writerSessionID !== sessionID || state.normalizationsAdoptedThrough < revision) return
        return { value: { ...value, state }, revision: found.revision, head: view.revision, base }
    }
    const existing = recovered(input.view)
    if (existing) return existing
    let receipt: Extract<CommitResult, { ok: true }> | undefined
    let observed: ReturnType<typeof recovered>
    try {
        const written = await commitIcmV2StateRebased(context, sessionID, {
            base, tenure: tenureStartOf(input.view), author, state: value.state, delta: delta(), operation, check: operation.check, ownsReset: input.ownsReset,
            rebase: async (fresh) => {
                operation.check()
                if (!sameLifetime(fresh.view)) throw new IcmV2Superseded("ICM normalization was composed in an ended enrollment")
                observed = recovered(fresh.view)
                if (observed) return null
                value = await revalue(fresh.view)
                base = fresh.view.revision
                return { state: value.state, delta: delta() }
            },
            accepted(result) { receipt = result },
        })
        operation.check()
        if (written.status === "unchanged" && observed) return observed
        if (written.status === "superseded") throw new Error(ICM_NOT_MANAGING) // CP-ctx-103 R5: another tenure began
        if (written.status === "rejected") throw new IcmV2NormalizationRefused(written.result)
        if (written.status !== "committed" || !receipt)
            throw new Error(`ICM normalization remains unsettled: ${written.status}`)
        return { value, revision: written.revision, head: written.revision, base, receipt }
    } catch (error) {
        operation.check()
        const current = await context.view(sessionID, { presented: false, boundary: "latest" })
        operation.check()
        // CP-ctx-103 R6 (review r5 finding 6): a lost receipt is recovered only in the enrollment and tenure the write was
        // composed in; a correction and a head state from another lifetime are never paired (`recovered` decides).
        if (current.owner !== "icm") throw error
        const observed = recovered(current)
        if (observed) return observed
        throw error
    }
}
