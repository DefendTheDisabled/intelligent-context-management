import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { loadIcmV2State } from "./loaded-state"
import type { CommitResult, ContextDomain, View } from "./owner-contract"
import { encodeIcmV2State, type EncodedIcmV2State, type IcmV2State } from "./state"

export interface IcmV2Application { dispatched: boolean; check(): void; finish(): void }
const applications = new WeakMap<object, Map<string, IcmV2Application>>()
const applyingEntries = new WeakMap<object, IcmV2Application>()
export class IcmV2ReadinessDeclined extends Error {}
export function assertIcmReady(context: object, sessionID: string, entry?: object): void {
    if (applications.get(context)?.has(sessionID) || (entry && applyingEntries.has(entry)))
        throw new IcmV2ReadinessDeclined("ICM application settlement is pending; this contribution was declined before publication")
}
export function beginIcmApplication(context: object, sessionID: string, entry: { released: boolean }): IcmV2Application {
    assertIcmReady(context, sessionID, entry)
    const active = applications.get(context) ?? new Map<string, IcmV2Application>()
    const operation: IcmV2Application = {
        dispatched: false,
        check() { if (entry.released || active.get(sessionID) !== operation || applyingEntries.get(entry) !== operation)
            throw new Error("ICM application lost its session authority") },
        finish() { if (active.get(sessionID) === operation) active.delete(sessionID)
            if (applyingEntries.get(entry) === operation) applyingEntries.delete(entry) },
    }
    applications.set(context, active); active.set(sessionID, operation); applyingEntries.set(entry, operation)
    return operation
}
export const icmApplication = (entry: object) => applyingEntries.get(entry)
export function releaseIcmApplication(context: object, sessionID: string, entry?: object): void {
    ((entry && applyingEntries.get(entry)) || applications.get(context)?.get(sessionID))?.finish()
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
    return encodeIcmV2State({ ...state, writerSessionID: sessionID,
        // Never turn an unnormalized foreign label datum into local proof.
        ...(state.writerSessionID === sessionID ? {} : {
            labelTemplateBase: null, labelTemplateHash: null,
        }),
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
    return context.commit(sessionID, {
        base: input.base,
        author: input.author,
        records: [],
        state: encodeIcmV2StateForSession(sessionID, input.state),
        ...(input.delta === undefined ? {} : { delta: input.delta }),
    })
}

/** Bounded M2b 38c458f4 port. Record-bearing compiler batches encode their valued
 * state atomically; this helper is only for genuine state-only events. */
export type IcmV2StateWriter = Pick<ContextDomain, "view" | "bodies" | "commit">
export interface IcmV2FreshState {
    readonly view: View
    readonly state: IcmV2State
    readonly resetOwed: boolean
}
export interface IcmV2RebasedWriteInput {
    readonly base: number
    readonly author: IcmV2StateAuthor
    readonly state: IcmV2State
    readonly delta?: unknown
    readonly ownsReset?: boolean
    /** Recompute only this writer's slots on fresh normalized state; null declines. */
    readonly rebase: (fresh: IcmV2FreshState) => IcmV2State | null | Promise<IcmV2State | null>
}
export type IcmV2RebasedWrite =
    | { readonly status: "committed"; readonly revision: number; readonly state: IcmV2State; readonly rebased: boolean }
    | { readonly status: "unchanged"; readonly revision: number; readonly rebased: true }
    | { readonly status: "released"; readonly rebased: true }
    | { readonly status: "rejected"; readonly result: Extract<CommitResult, { ok: false }>; readonly rebased: boolean }

/** Only a nonempty, exclusively stale-base refusal admits ONE normalized rebase.
 * No loop, local install, carried first-attempt delta, or overwritten unowned slot. */
export async function commitIcmV2StateRebased(
    context: IcmV2StateWriter, sessionID: Session.ID, write: IcmV2RebasedWriteInput,
): Promise<IcmV2RebasedWrite> {
    const attempt = (base: number, state: IcmV2State, delta?: unknown) =>
        commitIcmV2State(context, sessionID, { base, author: write.author, state, delta })
    const first = await attempt(write.base, write.state, write.delta)
    if (first.ok) return { status: "committed", revision: first.revision, state: write.state, rebased: false }
    if (!first.rejected.length || first.rejected.some((item) => item.code !== "stale-base"))
        return { status: "rejected", result: first, rebased: false }
    const view = await context.view(sessionID, { presented: false, boundary: "latest" })
    if (view.released) return { status: "released", rebased: true }
    const fresh = await loadIcmV2State(context, sessionID, view)
    if (fresh.resetOwed && !write.ownsReset) return { status: "unchanged", revision: view.revision, rebased: true }
    const next = await write.rebase({ view, state: fresh.state, resetOwed: fresh.resetOwed })
    if (next === null) return { status: "unchanged", revision: view.revision, rebased: true }
    const second = await attempt(view.revision, next)
    return second.ok ? { status: "committed", revision: second.revision, state: next, rebased: true }
        : { status: "rejected", result: second, rebased: true }
}
