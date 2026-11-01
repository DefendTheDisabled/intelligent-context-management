import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { loadIcmV2State } from "./loaded-state"
import type { CommitResult, ContextDomain, View } from "./owner-contract"
import { encodeIcmV2State, type EncodedIcmV2State, type IcmV2State } from "./state"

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
): Promise<Result> {
    return context.commit(sessionID, {
        base: input.base,
        author: input.author,
        records: [],
        state: encodeIcmV2StateForSession(sessionID, input.state),
        ...(input.delta === undefined ? {} : { delta: input.delta }),
    })
}

/** What a rebased write needs from Core: the commit, plus the raw read and bodies the
 * single K-8 load path uses. A plugin-bound `ContextDomain` satisfies it. */
export type IcmV2StateWriter = Pick<ContextDomain, "view" | "bodies" | "commit">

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
    readonly author: IcmV2StateAuthor
    readonly state: IcmV2State
    /** Valuation of the FIRST attempt; it describes that view, so a rebase does not carry it. */
    readonly delta?: unknown
    /** Only the compaction reaction applies a reset. Everyone else leaves it false (default),
     * and a rebase that finds one owed is dropped: committing the owed state would advance
     * the durable marker without the local policy reset that must accompany it. */
    readonly ownsReset?: boolean
    /** Called at most once, only after a lost compare-and-set, with fresh normalized K-8.
     * Recompute ONLY the slots this writer owns on `fresh.state` and return it (or a
     * replacement); every other slot already holds its newer writer's value, and copying a
     * slot out of the first attempt would overwrite it. Return null when the fresh state
     * already holds this writer's intent or the intent no longer applies. */
    readonly rebase: (fresh: IcmV2FreshState) => IcmV2State | null | Promise<IcmV2State | null>
}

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
    /** The fresh read shows the session released. Nothing was written. */
    | { readonly status: "released"; readonly rebased: true }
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
 * A state-only commit moves Core's revision R to R+1 and leaves presentation alone.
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
    const attempt = (base: number, state: IcmV2State, delta?: unknown) =>
        commitIcmV2State(context, sessionID, { base, author: write.author, state, delta })
    const first = await attempt(write.base, write.state, write.delta)
    if (first.ok)
        return { status: "committed", revision: first.revision, state: write.state, rebased: false }
    // Only a lost compare-and-set is rebased; any other refusal is Core's verdict on the write.
    if (!first.rejected.length || first.rejected.some((item) => item.code !== "stale-base"))
        return { status: "rejected", result: first, rebased: false }
    const view = await context.view(sessionID, { presented: false, boundary: "latest" })
    if (view.released) return { status: "released", rebased: true }
    const fresh = await loadIcmV2State(context, sessionID, view)
    if (fresh.resetOwed && !write.ownsReset)
        return { status: "unchanged", revision: view.revision, rebased: true }
    const next = await write.rebase({ view, state: fresh.state, resetOwed: fresh.resetOwed })
    if (next === null) return { status: "unchanged", revision: view.revision, rebased: true }
    const second = await attempt(view.revision, next)
    return second.ok
        ? { status: "committed", revision: second.revision, state: next, rebased: true }
        : { status: "rejected", result: second, rebased: true }
}
