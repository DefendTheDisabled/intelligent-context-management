import type { LLMRequest, Message } from "@opencode/ai/effect"
import type { Agent } from "@opencode/schema/agent"
import type { Percent } from "@opencode/schema/config/compaction"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { TokenUsage } from "@opencode/schema/token-usage"

/** Promise contract restated locally so the build never depends on the ignored
 * .c0 export. Bidirectional type checks against the accepted C0 pin verify every public
 * type used here. There are no runtime host implementations in this module. */
export const ICM_HOOK_BUDGETS = {
    owns: 50, preRender: 50, project: 100, floor: 100, prepared: 25, lifecycle: 1000,
} as const
export interface ContextApi {
    readonly major: number
    readonly features: readonly string[]
}
export interface ContextStatus {
    readonly enrolled: boolean
    readonly owner?: string
    readonly status: "active" | "absent" | "incompatible" | "failing"
    readonly mode: "managed" | "native"
}
export interface ContextApiIncompatible {
    readonly _tag: "ContextApiIncompatible"
    readonly core: number
    readonly plugin: number
    readonly missing?: readonly string[]
}
export interface ContextOwnerMismatch {
    readonly _tag: "ContextOwnerMismatch"
    readonly caller: string
    readonly owner: string
}
export interface ContextOwnerConflict {
    readonly _tag: "ContextOwnerConflict"
    readonly owner: string
    readonly current: string
}
type Revision = number
interface SeqInterval { readonly lo: number; readonly hi: number }
export interface LabelTemplate {
    readonly emit: boolean
    readonly separator: string
    readonly open: string
    readonly prefix: string
    readonly blockPrefix: string
    readonly minDigits: number
    readonly close: string
}
interface ToolTarget {
    readonly messageID: SessionMessage.ID
    readonly callID: string
    readonly ordinal?: never
}
interface TextTarget {
    readonly messageID: SessionMessage.ID
    readonly callID?: never
    readonly ordinal: number
}
interface RowTarget {
    readonly messageID: SessionMessage.ID
    readonly callID?: never
    readonly ordinal?: never
}
type ContextRecord = { readonly id: string; readonly meta?: unknown } & (
    | { readonly kind: "omit"; readonly intervals: readonly SeqInterval[]; readonly keep?: readonly SessionMessage.ID[]; readonly unit?: string }
    | { readonly kind: "carrier"; readonly anchor: SessionMessage.ID; readonly text: string }
    | ({ readonly kind: "replace"; readonly target: ToolTarget; readonly field: "tool.output"; readonly value: string } & ReplacementLifetime)
    | { readonly kind: "replace"; readonly target: ToolTarget; readonly field: "tool.input"; readonly value: Readonly<Record<string, unknown>>; readonly recoverable?: never; readonly unit?: string }
    | ({ readonly kind: "replace"; readonly target: TextTarget | RowTarget; readonly field: "text"; readonly value: string } & ReplacementLifetime)
    | { readonly kind: "dropItem"; readonly target: { readonly messageID: SessionMessage.ID; readonly callID: string }; readonly unit?: string }
    | { readonly kind: "hideCarrier"; readonly carrier: string }
)
type ReplacementLifetime =
    | { readonly recoverable?: false; readonly unit?: string }
    | { readonly recoverable: true; readonly unit?: never }
type Author =
    | { readonly kind: "tool-call"; readonly messageID: SessionMessage.ID; readonly callID: string }
    | { readonly kind: "preparation" }
    | { readonly kind: "operator" }
    | { readonly kind: "import"; readonly anchor: SessionMessage.ID }
interface OwnerState { readonly version: number; readonly blob: unknown }
interface CommitInput {
    readonly base: Revision
    readonly author: Exclude<Author, { readonly kind: "import" }>
    readonly records: readonly ContextRecord[]
    readonly retire?: readonly string[]
    readonly supersede?: readonly { readonly by: string; readonly ids: readonly string[] }[]
    readonly state?: OwnerState
    readonly delta?: unknown
    readonly labels?: LabelTemplate | null
}
interface ImportCommitInput extends Omit<CommitInput, "author"> {
    readonly author: Extract<Author, { readonly kind: "import" }>
    readonly groups: readonly {
        readonly author: { readonly messageID: SessionMessage.ID; readonly callID: string } |
            { readonly messageID: SessionMessage.ID } | { readonly legacy: "own-row" }
        readonly records: readonly string[]
    }[]
    readonly labelMap?: readonly { readonly messageID: SessionMessage.ID; readonly ordinal: number }[]
    readonly dryRun?: boolean
}
type RejectionCode = "stale-base" | "handed-over" | "floor-window" | "not-owner" | "unknown-author" |
    "unknown-target" | "not-settled" | "after-author" | "keep-only-target" |
    "not-local-terminal" | "split-row" | "duplicate-id" | "duplicate-sibling" |
    "anchor-absent" | "empty-carrier" | "import-not-empty" | "schema"
interface Rejection { readonly code: RejectionCode; readonly record?: string; readonly detail?: string }
interface Normalized { readonly record: string; readonly kept: readonly SessionMessage.ID[] }
export type CommitResult =
    | { readonly ok: true; readonly revision: Revision; readonly normalized?: readonly Normalized[]; readonly closure?: readonly string[] }
    | { readonly ok: false; readonly rejected: readonly Rejection[] }
export type Boundary = "latest" | "local" | Model.Ref
interface Population {
    readonly boundary: number
    readonly kept?: { readonly from: number; readonly to: number }
    readonly skipped: readonly number[]
}
export type Lineage = ReadonlyMap<string, boolean>
export type LineageEntry = Pick<View["records"][number], "id" | "kind" | "anchorSeq" | "supersedes" | "retired">
export declare function contains(intervals: readonly SeqInterval[], seq: number): boolean
export declare function lineage(records: readonly LineageEntry[], population: SeqInterval): Lineage
export declare function applies(
    entry: { readonly unit?: string; readonly anchorSeq?: number },
    population: SeqInterval,
    index: Lineage,
): boolean
export interface View {
    readonly revision: Revision
    readonly owner?: string
    readonly enrolledSeq?: number
    /** Present only on a Core with owner takeover, and only after a takeover by a different owner
     * (CP-ocp-097 §17.54). ICM fences records and commits before it (CP-ctx-103, `scopeToHandover`). */
    readonly tenureStart?: number
    readonly fork?: { readonly parent: Session.ID; readonly through: number }
    readonly population?: Population
    readonly rows: readonly {
        readonly seq: number
        readonly id: SessionMessage.ID | `ctx_${string}`
        readonly type: SessionMessage.Type
        readonly keepOnly: boolean
        readonly ordinal?: number
        readonly userOnly?: true
    }[]
    readonly records: readonly {
        readonly id: string
        readonly kind: ContextRecord["kind"]
        readonly targets: readonly SessionMessage.ID[]
        readonly authorMessageID?: SessionMessage.ID
        readonly authorSeq?: number
        readonly createdSeq: number
        readonly supersedes: readonly string[]
        readonly anchorSeq?: number
        readonly unit?: string
        readonly masked: boolean
        readonly retired?: { readonly reason: "owner" | "closure" | "released" | "content-changed"; readonly rev: Revision }
        readonly meta?: unknown
        readonly record?: ContextRecord
    }[]
    readonly commits: readonly {
        readonly revision: Revision
        readonly authorKind: Author["kind"]
        readonly authorMessageID: SessionMessage.ID
        readonly authorSeq: number
        readonly delta?: unknown
        readonly deltaStale: boolean
        readonly normalized?: readonly Normalized[]
    }[]
    readonly template: LabelTemplate | null
    readonly state?: OwnerState
}
export interface Reading {
    readonly assistantMessageID: SessionMessage.ID
    readonly revision?: Revision
    readonly attempt?: number
    readonly seq: number
    readonly tokens: TokenUsage.Info
}
export interface PreRenderFacts {
    readonly sessionID: Session.ID
    readonly agent: Agent.ID
    readonly model: Model.Ref
    readonly apiModelID: string
    readonly revision: Revision
    readonly notices: { readonly requestOnly: "allow" | "refuse"; readonly source: "user" | "plugin" | "default" }
    readonly capacity: {
        readonly context: number
        readonly input: number
        readonly output: number
        /** Whether native automatic or overflow compaction can run for this session.
         * Always false for a session an owner manages (CP-ocp-097 §17.3 gate); the host's `compaction.auto`
         * setting does not change it. */
        readonly auto: boolean
        readonly buffer?: number | Percent
        readonly ceiling: number
    }
    readonly reading?: Reading
}
interface ProjectInput extends PreRenderFacts {
    readonly assistantMessageID: SessionMessage.ID
    readonly attempt: number
    readonly request: LLMRequest
    readonly sources: ReadonlyMap<Message, { readonly row: SessionMessage.ID | `ctx_${string}`; readonly item?: number }>
}
type FloorBatch = Omit<CommitInput, "author">
interface FloorResult { readonly commit?: FloorBatch; readonly fallback?: FloorBatch }
type FloorInput = {
    readonly sessionID: Session.ID
    readonly revision: Revision
    readonly projected: number
    readonly tailSeq: number
} & (
    | { readonly mode: "prepare" }
    | { readonly mode: "late"; readonly target: number; readonly rejected: unknown; readonly counts?: { readonly input: number; readonly limit: number; readonly unit: "tokens" } }
)
interface PreparedInput {
    readonly floor?: {
        readonly mode: "prepare" | "late"
        readonly accepted: "commit" | "fallback" | "none"
        readonly rejected?: readonly { readonly batch: "commit" | "fallback"; readonly rejections: readonly Rejection[] }[]
    }
    readonly sessionID: Session.ID
    readonly assistantMessageID: SessionMessage.ID
    readonly attempt: number
    readonly revision: Revision
    readonly boundary: Boundary
    readonly population: Population
    readonly intervals: readonly SeqInterval[]
    readonly request: LLMRequest
}
export type LifecycleEvent =
    | { readonly type: "fork"; readonly sessionID: Session.ID; readonly parentID: Session.ID; readonly rows: ReadonlyArray<readonly [SessionMessage.ID, SessionMessage.ID]> }
    | { readonly type: "revert"; readonly sessionID: Session.ID; readonly boundary: number; readonly deletedAssistantIDs: readonly SessionMessage.ID[]; readonly droppedSyntheticIDs: readonly SessionMessage.ID[] }
    | { readonly type: "retired"; readonly sessionID: Session.ID; readonly ids: readonly string[]; readonly reason: "content-changed" }
    | { readonly type: "import"; readonly sessionID: Session.ID; readonly revision: Revision }
    | { readonly type: "reconcile"; readonly sessionID: Session.ID }
/** A project answer. `outputBudget: "separate"` (C0 dc53, CP-ocp-097 §17.42 Q-AX) claims the route bills output
 * separately from input, so Core fits the primary request's output without subtracting input. ICM states it only
 * where `separateOutputBudget` holds (first-party Gemini 3 and 2.5 on `google`, not Antigravity); every other ICM
 * request keeps the shared-window fit. `cacheAnchor` (C0 a39968a9be, CP-ocp-126; CP-ctx-099 §2.1) states that this
 * request's messages through the last one sourced to `row`, and its first user message, stay unchanged in the requests
 * that follow, and asks Core to keep a cache breakpoint there on this request. Core may decline; a declined anchor
 * leaves today's layout byte-identical. ICM declares it only when `api.features` lists "cache-anchor", never in
 * `requires`. Mirrored for the contract key checks. */
export interface Projection {
    readonly figure: number
    readonly overTrigger: boolean
    readonly outputBudget?: "separate"
    readonly cacheAnchor?: { readonly row: SessionMessage.ID | `ctx_${string}` }
}
/** Core awaits a hook or takes its plain value; ICM's own hooks are async and every ICM caller awaits them. */
export interface OwnerHooks {
    readonly preRender: (facts: PreRenderFacts) => void | Promise<void>
    readonly project: (input: ProjectInput) => Projection | Promise<Projection>
    readonly floor: (input: FloorInput) => FloorResult | Promise<FloorResult>
    readonly prepared: (input: PreparedInput) => void | Promise<void>
    readonly lifecycle: (event: LifecycleEvent) => void | Promise<void>
}
/** parentID is the session's parent, undefined for a top-level session. It is immutable. */
export interface OwnsFacts {
    readonly parentID: Session.ID | undefined
}
export interface RegisterInput {
    readonly owner: string
    readonly api: number
    readonly requires?: readonly string[]
    readonly owns: (session: Session.ID, agent: Agent.ID, model: Model.Ref, facts: OwnsFacts) => boolean | Promise<boolean>
    readonly labels?: LabelTemplate | null
    readonly hooks: OwnerHooks
}
type PresentedMessage = SessionMessage.Info |
    (Omit<SessionMessage.Synthetic, "id"> & { readonly id: `ctx_${string}` })
type ViewOptions = { readonly since?: Revision; readonly bodies?: boolean } & (
    | { readonly presented: true; readonly boundary: Boundary }
    | { readonly presented: false; readonly boundary?: Boundary }
)
export interface ContextDomain {
    readonly api: ContextApi
    readonly register: (input: RegisterInput) => Promise<{ readonly dispose: () => Promise<void> }>
    readonly view: (sessionID: Session.ID, options: ViewOptions) => Promise<View>
    readonly bodies: (sessionID: Session.ID, ids: readonly SessionMessage.ID[] | undefined,
        options: { readonly presented: true; readonly boundary: Boundary } | { readonly presented: false }) => Promise<readonly PresentedMessage[]>
    readonly commit: (sessionID: Session.ID, input: CommitInput | ImportCommitInput) => Promise<CommitResult>
    readonly readings: (sessionID: Session.ID, options: { readonly since?: number }) => Promise<readonly Reading[]>
}
