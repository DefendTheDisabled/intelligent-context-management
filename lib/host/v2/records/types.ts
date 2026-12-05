import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { IcmV2Boundary, IcmV2Population } from "../session-state"
import type { EncodedIcmV2State } from "../state"

/** Structural consumer of CP-ocp-097. Exact compatibility is checked against the pinned C0 types. */
type Base = { readonly id: string; readonly meta?: unknown }
type ToolTarget = {
    readonly messageID: SessionMessage.ID
    readonly callID: string
    readonly ordinal?: never
}
type TextTarget = {
    readonly messageID: SessionMessage.ID
    readonly callID?: never
    readonly ordinal: number
}
type RowTarget = {
    readonly messageID: SessionMessage.ID
    readonly callID?: never
    readonly ordinal?: never
}
type Recovery =
    | { readonly recoverable?: false; readonly unit?: string }
    | { readonly recoverable: true; readonly unit?: never }
export type CoreRecord = Base &
    (
        | {
              readonly kind: "omit"
              readonly intervals: readonly { readonly lo: number; readonly hi: number }[]
              readonly keep?: readonly SessionMessage.ID[]
              readonly unit?: string
          }
        | { readonly kind: "carrier"; readonly anchor: SessionMessage.ID; readonly text: string }
        | ({
              readonly kind: "replace"
              readonly field: "tool.output"
              readonly target: ToolTarget
              readonly value: string
          } & Recovery)
        | {
              readonly kind: "replace"
              readonly field: "tool.input"
              readonly target: ToolTarget
              readonly value: Readonly<Record<string, unknown>>
              readonly recoverable?: never
              readonly unit?: string
          }
        | ({
              readonly kind: "replace"
              readonly field: "text"
              readonly target: TextTarget | RowTarget
              readonly value: string
          } & Recovery)
        | {
              readonly kind: "dropItem"
              readonly target: { readonly messageID: SessionMessage.ID; readonly callID: string }
              readonly unit?: string
          }
        | { readonly kind: "hideCarrier"; readonly carrier: string }
    )
export interface CoreRecordView {
    readonly id: string
    readonly kind: CoreRecord["kind"]
    readonly targets: readonly SessionMessage.ID[]
    readonly authorMessageID?: SessionMessage.ID
    readonly authorSeq?: number
    readonly createdSeq: number
    readonly supersedes: readonly string[]
    /** CP-097 v0.14+, frozen at b84b9ac57c. */
    readonly unit?: string
    readonly anchorSeq?: number
    readonly masked: boolean
    readonly retired?: {
        readonly reason: "owner" | "closure" | "released" | "content-changed"
        readonly rev: number
    }
    readonly meta?: unknown
    readonly record?: CoreRecord
}
export interface CoreViewRow {
    readonly seq: number
    readonly id: SessionMessage.ID | `ctx_${string}`
    readonly type: SessionMessage.Type
    readonly keepOnly: boolean
    readonly ordinal?: number
    /** Q-AT: a user-only note (receipt). Never model input, an ordinal, a target, an anchor or an author. */
    readonly userOnly?: true
}
export interface CoreView {
    readonly revision: number
    readonly owner?: string
    readonly enrolledSeq?: number
    /** CP-ocp-097 §17.54: the seq of the latest takeover by a different owner; absent until one (and on a Core
     * without owner takeover). Records and commits before it are that earlier owner's history (CP-ctx-103). */
    readonly tenureStart?: number
    readonly fork?: { readonly parent: Session.ID; readonly through: number }
    readonly population?: IcmV2Population
    readonly rows: readonly CoreViewRow[]
    readonly records: readonly CoreRecordView[]
    readonly commits: readonly {
        readonly revision: number
        readonly authorKind: "tool-call" | "operator" | "preparation" | "import"
        readonly authorMessageID: SessionMessage.ID
        readonly authorSeq: number
        readonly delta?: unknown
        readonly deltaStale: boolean
        readonly normalized?: readonly {
            readonly record: string
            readonly kept: readonly SessionMessage.ID[]
        }[]
    }[]
    readonly template: {
        readonly emit: boolean
        readonly separator: string
        readonly open: string
        readonly prefix: string
        readonly blockPrefix: string
        readonly minDigits: number
        readonly close: string
    } | null
    readonly state?: EncodedIcmV2State
}
export type CoreAuthor =
    | { readonly kind: "tool-call"; readonly messageID: SessionMessage.ID; readonly callID: string }
    | { readonly kind: "preparation" }
    | { readonly kind: "operator" }
export interface CoreCommit {
    readonly base: number
    readonly author: CoreAuthor
    readonly records: readonly CoreRecord[]
    readonly retire?: readonly string[]
    readonly supersede?: readonly { readonly by: string; readonly ids: readonly string[] }[]
    readonly state?: EncodedIcmV2State
    readonly delta?: unknown
}
export type CoreResult =
    | {
          readonly ok: true
          readonly revision: number
          readonly normalized?: readonly {
              readonly record: string
              readonly kept: readonly SessionMessage.ID[]
          }[]
          readonly closure?: readonly string[]
      }
    | {
          readonly ok: false
          readonly rejected: readonly {
              readonly code: string
              readonly record?: string
              readonly detail?: string
          }[]
      }
export type CoreBody =
    | SessionMessage.Info
    | (Omit<SessionMessage.Synthetic, "id"> & { readonly id: `ctx_${string}` })
export interface RecordCore {
    view(
        session: Session.ID,
        options: { presented: false; boundary?: IcmV2Boundary; bodies?: boolean; since?: number },
    ): Promise<CoreView>
    bodies(
        session: Session.ID,
        ids: readonly SessionMessage.ID[] | undefined,
        options: { presented: false },
    ): Promise<readonly CoreBody[]>
    commit(session: Session.ID, input: CoreCommit): Promise<CoreResult>
}
