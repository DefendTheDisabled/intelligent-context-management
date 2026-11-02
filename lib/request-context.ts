/**
 * CP-ctx-065 §4.4 (H4) - the messages-transform input OpenCode hands each plugin.
 *
 * Today's host passes `{}`. A host carrying CP-ocp-048 passes, per plugin:
 *
 *     { sessionID, responseID, model: { providerID, modelID },
 *       notices: { requestOnly, store? }, presentation: { declare }, purpose }
 *
 * The field names are a cross-project contract (CP-ocp-048 §3.4, "names are a contract"). Every
 * field is optional in the published plugin types, so this reader is defensive: a missing or
 * malformed field reads as absent, and a host that supplies nothing yields an empty context, which
 * every consumer treats as today's request-only delivery (§4.1: "A producer that receives no
 * value - an older host - behaves as under `"allow"`").
 *
 * This module only reads. Caching the context for the same request's system transform, and what
 * each consumer does with it, belong to their own modules.
 */

import type { NoticeKind } from "./messages/notice"
import { hostToolBinding } from "./host/tool-binding"

export type RequestOnlyPolicy = "allow" | "refuse"

export interface NoticeStoreInput {
    producer: string
    key: string
    text: string
    kind?: NoticeKind
}

export type NoticeStoreResult = "stored" | "existing" | "refused"

export type NoticeStore = (input: NoticeStoreInput) => Promise<NoticeStoreResult>

export type PresentationDeclare = (ids: string[]) => void

export interface ServingModel {
    providerID: string
    modelID: string
}

export interface RequestContext {
    sessionID?: string
    /** The response record being prepared (H4). */
    responseID?: string
    /** Internal v2 composition key for a post-floor suffix. Never a response/clock identity,
     * never read from host input; ordinary v1 preparations keep prep:<responseID>. */
    noticeKey?: string
    /** The model serving THIS request, including a content-filter fallback (§4.8). */
    servingModel?: ServingModel
    /** Absent when the host supplied no policy (an older host). */
    requestOnly?: RequestOnlyPolicy
    /** H2's writer: present on every `"prompt"` preparation under both policies, absent otherwise. */
    store?: NoticeStore
    /** H8's declaration function, valid only during this plugin's call. */
    declare?: PresentationDeclare
    purpose?: "prompt" | "compaction"
    /** C-29: this request's observed post-discovery offer, empty included. */
    managementTools?: readonly string[]
}

export type ManagementToolsView =
    | { readonly kind: "observed"; readonly names: readonly string[] }
    | { readonly kind: "unobserved" }
    | { readonly kind: "config" }

/** No per-session host inference or cross-request cache: activation's host binding
 * distinguishes v1's config path from v2's unobserved state, including after reset. */
export function managementToolsView(ctx: RequestContext | undefined): ManagementToolsView {
    const names = ctx?.managementTools
    if (names !== undefined) return { kind: "observed", names }
    return hostToolBinding().host === "v2" ? { kind: "unobserved" } : { kind: "config" }
}

const nonEmptyString = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined

export function readTransformInput(input: unknown): RequestContext {
    const raw = asRecord(input)
    if (!raw) return {}
    const ctx: RequestContext = {}

    if (nonEmptyString(raw.sessionID)) ctx.sessionID = raw.sessionID
    if (nonEmptyString(raw.responseID)) ctx.responseID = raw.responseID

    const model = asRecord(raw.model)
    if (model && nonEmptyString(model.providerID) && nonEmptyString(model.modelID)) {
        ctx.servingModel = { providerID: model.providerID, modelID: model.modelID }
    }

    const notices = asRecord(raw.notices)
    if (notices) {
        if (notices.requestOnly === "allow" || notices.requestOnly === "refuse") {
            ctx.requestOnly = notices.requestOnly
        }
        if (typeof notices.store === "function") {
            ctx.store = notices.store as NoticeStore
        }
    }

    const presentation = asRecord(raw.presentation)
    if (presentation && typeof presentation.declare === "function") {
        ctx.declare = presentation.declare as PresentationDeclare
    }

    if (raw.purpose === "prompt" || raw.purpose === "compaction") ctx.purpose = raw.purpose

    return ctx
}

/**
 * The delivery a producer applies to this request. `"refuse"` only when the host said so; an
 * absent policy is today's request-only delivery. Explicit user values and ICM's `config()`
 * default have already been resolved by the host into `requestOnly` (§4.1, P5).
 */
export const effectiveDelivery = (ctx: RequestContext): RequestOnlyPolicy =>
    ctx.requestOnly === "refuse" ? "refuse" : "allow"

/** Both the composer and its deferred shown callbacks must capture the SAME key. */
export const preparationNoticeKey = (ctx: RequestContext): string | null =>
    ctx.responseID ? ctx.noticeKey ?? `prep:${ctx.responseID}` : null

/** Whether this request's host supplied a delivery policy at all (a host carrying H4). */
export const hostSuppliesPolicy = (ctx: RequestContext): boolean => ctx.requestOnly !== undefined
