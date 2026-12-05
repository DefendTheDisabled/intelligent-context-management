/**
 * CP-ctx-065 4.4 (H4) - the per-request context ICM's producers consume.
 *
 * v2's request driver writes it field by field from its preparation event
 * (`host/v2/request-driver.ts`): session, response, serving model, the host-resolved
 * `requestOnly` policy and purpose. v1's transform-input parser, which read the same fields
 * from the CP-ocp-048 messages-transform input, left the 3.x line with the v1 transform.
 * An absent policy is request-only delivery (4.1: "A producer that receives no value - an
 * older host - behaves as under `"allow"`").
 *
 * This module defines the context and the pure readers over it; what each consumer does with
 * it belongs to their own modules.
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

/** `withheld`: the writer chose not to store it (CP-ctx-094 C-2: a bare status its row's own application made stale). */
export type NoticeStoreResult = "stored" | "existing" | "refused" | "withheld"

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
