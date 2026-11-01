import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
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
): Promise<Result> {
    return context.commit(sessionID, {
        base: input.base,
        author: input.author,
        records: [],
        state: encodeIcmV2StateForSession(sessionID, input.state),
        ...(input.delta === undefined ? {} : { delta: input.delta }),
    })
}
