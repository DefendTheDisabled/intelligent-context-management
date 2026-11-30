/**
 * CP-ctx-081: the ICM 3.x debug snapshot record.
 *
 * One self-contained file per captured request: `{"icmSnapshot":1,"header":…,"request":…,"sources":…}`, one
 * compact `JSON.stringify`. The request is an ALLOWLIST projection of Core's final `LLMRequest`: the content fields
 * keep Core's values by reference, so their serialized bytes equal `JSON.stringify(request[k])`; the model becomes a
 * descriptor of named values; `http`, `headers` and `providerOptions` keep only names; `timeout` and `includeRaw` are
 * kept in their declared shapes (CP-ctx-101 C4b); every other field, present or added by Core later, is written as
 * `{"icm":"omitted"}`. Values outside the content fields can carry credentials (headers,
 * query, route defaults, base URLs), and a capture is read by agents who may send it to a model provider, so none of
 * those values is ever written. Every transformed field is an object whose `icm` property names its treatment.
 *
 * Pure: no I/O, no session state. The header is frozen by the caller at `prepared`; serialization runs later,
 * outside Core's bounded wait (cost fix D3), and reads only Core's immutable request and source map.
 */
import type { SnapshotPublicationNames } from "../../log-paths"
import type { SessionState } from "../../state/types"

export const SNAPSHOT_FORMAT_VERSION = 1

/** Fields kept exactly. `cache` and `promptCacheKey` are built by Core from typed inputs (the model's TTL setting
 * and the session ID); a producer writing a free value into either would reopen this list (CP-ctx-081 EP-2).
 * CP-ctx-101 C4: from the v2.4.3 merge the generation settings are top-level request fields (`@opencode/ai`
 * schema/options.ts `GENERATION_KEYS`), not one `generation` object; both forms are kept. They are numbers and
 * stop strings. The merge's transport fields have their own treatments in `projectRequest` (CP-ctx-101 C4b). */
export const SNAPSHOT_CONTENT_FIELDS: readonly string[] = Object.freeze([
    "system",
    "messages",
    "tools",
    "toolChoice",
    "generation",
    "maxTokens",
    "temperature",
    "topP",
    "topK",
    "frequencyPenalty",
    "presencePenalty",
    "seed",
    "stop",
    "cache",
    "promptCacheKey",
])
const KEPT = new Set(SNAPSHOT_CONTENT_FIELDS)
/** CP-ctx-101 S5 (review R3-S4): Core types these knobs but does not check them at runtime (`mergeGeneration` copies
 * by key), so the capture keeps only the shapes `GenerationOptionsFields` declares: a finite number, and `stop` as an
 * array of strings, rebuilt as a fresh plain array so nothing but those strings is serialized (no holes, no custom
 * serialization). Any other value, a bare stop string included, is written as omitted, so a value of another shape
 * cannot carry content the allowlist was not opened for. Other kept fields return unchanged. */
const NUMBER_KNOBS = new Set(["maxTokens", "temperature", "topP", "topK", "frequencyPenalty", "presencePenalty", "seed"])
const OMITTED = Object.freeze({ icm: "omitted" })
const keptValue = (key: string, value: unknown): unknown => {
    if (NUMBER_KNOBS.has(key)) return typeof value === "number" && Number.isFinite(value) ? value : OMITTED
    if (key !== "stop") return value
    if (!Array.isArray(value)) return OMITTED
    // Review R4-S3: each index is read once, as a data property, and that same primitive is checked and copied; a hole,
    // an accessor or any non-string omits the whole value.
    const copy: string[] = []
    for (let index = 0; index < value.length; index++) {
        const slot = Object.getOwnPropertyDescriptor(value, index)
        if (!slot || !("value" in slot) || typeof slot.value !== "string") return OMITTED
        copy.push(slot.value)
    }
    return copy
}

export type SnapshotFigure =
    | { readonly state: "done"; readonly projected: number | null; readonly overTrigger: boolean | null }
    | { readonly state: "pending" }
    | { readonly state: "failed" }
    | { readonly state: "none" }

/** The five fields of the management capture predicate (`hooks.ts` `shouldSaveContextSnapshot`), the resolved
 * management mode and the management cycle. Sampled where the capture decision is sampled: at row capture, before
 * notice insertion can close an exiting phase or checkpoint; at `prepared` only when the row has no draft. */
export interface SnapshotPhase {
    readonly sampledAt: "row-capture" | "prepared"
    readonly mode: string | null
    readonly management: boolean
    readonly entered: boolean
    readonly checkpoint: boolean
    readonly checkpointClosing: boolean
    readonly overflow: boolean
    readonly cycle: number | null
}

/** The `project` facts a descriptor uses, copied when `project` starts. */
export interface SnapshotFacts {
    readonly ref: { readonly providerID: string | number | null; readonly id: string | number | null; readonly variant: string | number | null }
    readonly apiModelID: string | number | null
    readonly limits: { readonly context: number | null; readonly input: number | null; readonly output: number | null }
}

export type SnapshotSourceMap = ReadonlyMap<object, { readonly row: string; readonly item?: number }>

/** Kept from `project` to `prepared` for the same request object (CP-ctx-081 C-2). */
export interface SnapshotCaptureRecord {
    readonly sources: SnapshotSourceMap
    readonly facts: SnapshotFacts
    figure: SnapshotFigure
}

export interface SnapshotHeader {
    readonly sessionID: string
    readonly assistantMessageID: string
    readonly attempt: number
    readonly revision: number
    readonly capture: { readonly mode: "all" | "management"; readonly reasons: readonly ("phase" | "floor")[] }
    readonly phase: SnapshotPhase | null
    readonly figure: SnapshotFigure
    readonly floor: unknown
    readonly messages: number
}

/** Everything the deferred writer needs, frozen at `prepared`. */
export interface SnapshotCapture {
    readonly names: SnapshotPublicationNames
    readonly header: SnapshotHeader
    readonly facts: SnapshotFacts | null
    readonly sources: SnapshotSourceMap | undefined
}

export type SnapshotSources = { readonly available: boolean; readonly rows: readonly (readonly [string] | readonly [string, number] | null)[] }

const string = (value: unknown): string | null => (typeof value === "string" ? value : null)
const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null)
/** A descriptor value: kept only when it is a string or a finite number (CP-ctx-081 §4.3). */
const scalar = (value: unknown): string | number | null => string(value) ?? number(value)
/** One named property, never an iteration; a throwing getter reads as absent. */
const read = (value: unknown, key: string): unknown => {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined
    try {
        return (value as Record<string, unknown>)[key]
    } catch {
        return undefined
    }
}
const names = (value: unknown): string[] => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return []
    try {
        return Object.keys(value)
    } catch {
        return []
    }
}

export function samplePhase(state: SessionState, sampledAt: SnapshotPhase["sampledAt"]): SnapshotPhase {
    return {
        sampledAt,
        mode: string(state.resolvedMode),
        management: state.contextAwareness.managementPhaseActive === true,
        entered: state.managementPhaseEntryThisStep === true,
        checkpoint: state.assessmentCheckpointActive === true,
        checkpointClosing: state.assessmentCompletePending === true,
        overflow: state.overflowEventThisStep === true,
        cycle: number(state.contextAwareness.managementCycleCount),
    }
}

/** Copies the descriptor's named values from Core's `project` input, by name only. */
export function snapshotFacts(input: { readonly model?: unknown; readonly apiModelID?: unknown; readonly capacity?: unknown }): SnapshotFacts {
    const ref = input.model
    const capacity = input.capacity
    return {
        ref: { providerID: scalar(read(ref, "providerID")), id: scalar(read(ref, "id")), variant: scalar(read(ref, "variant")) },
        apiModelID: scalar(input.apiModelID),
        limits: {
            context: number(read(capacity, "context")),
            input: number(read(capacity, "input")),
            output: number(read(capacity, "output")),
        },
    }
}

/** Scheme, host and path of a base URL: no user information, query or fragment (CP-ctx-081 DD-4). */
export function reduceBaseURL(value: unknown): string | null {
    if (typeof value !== "string") return null
    try {
        const url = new URL(value)
        return `${url.protocol}//${url.host}${url.pathname}`
    } catch {
        return null
    }
}

export function describeModel(model: unknown, facts: SnapshotFacts | null) {
    const route = read(model, "route")
    return {
        icm: "descriptor",
        provider: scalar(read(model, "provider")),
        id: scalar(read(model, "id")),
        ref: facts ? facts.ref : null,
        apiModelID: facts ? facts.apiModelID : null,
        route: {
            id: scalar(read(route, "id")),
            protocol: scalar(read(route, "protocol")),
            transport: scalar(read(read(route, "transport"), "id")),
            baseURL: reduceBaseURL(read(read(route, "endpoint"), "baseURL")),
        },
        limits: facts ? facts.limits : null,
    }
}

/**
 * CP-ctx-101 C4b: the transport fields the v2.4.3 merge moved to the top level of the request (`@opencode/ai`
 * schema/options.ts `TransportOptions`, `schema/messages.ts` `LLMRequest`).
 * - `headers` carries the session's identifiers and any credential a plugin adds, so only its names are written.
 * - `timeout` is milliseconds, `false`, or per-phase limits (`total`, `headers`, `chunk`); it is kept in exactly
 *   that shape and omitted in any other.
 * - `includeRaw` is kept when it is a boolean.
 * - `id` is a free string that Core's session request does not set (`session/model-request.ts`, `ai.request({…})`),
 *   so it has no shape to check and stays omitted, like `fetch`.
 * `http` keeps names only (`describeHttp`); its `tls` client certificate and key are never written, only the name.
 */
const TIMEOUT_PHASES = new Set(["total", "headers", "chunk"])
const httpTimeout = (value: unknown) => value === false || (typeof value === "number" && Number.isFinite(value) && value > 0)
const keptTimeout = (value: unknown): unknown => {
    if (httpTimeout(value)) return value
    if (value === null || typeof value !== "object" || Array.isArray(value)) return OMITTED
    const copy: Record<string, number | false> = {}
    for (const key of Object.keys(value)) {
        const slot = Object.getOwnPropertyDescriptor(value, key)
        if (!TIMEOUT_PHASES.has(key) || !slot || !("value" in slot)) return OMITTED
        if (slot.value === undefined) continue
        if (!httpTimeout(slot.value)) return OMITTED
        copy[key] = slot.value
    }
    return copy
}
const transportValue = (key: string, value: unknown): unknown => {
    if (key === "headers") return { icm: "names", names: names(value) }
    if (key === "timeout") return keptTimeout(value)
    if (key === "includeRaw") return typeof value === "boolean" ? value : OMITTED
    return OMITTED
}
const TRANSPORT = new Set(["headers", "timeout", "includeRaw"])

const HTTP_NAMED = new Set(["headers", "query", "body"])
export function describeHttp(http: unknown) {
    const other: string[] = []
    for (const key of names(http)) if (!HTTP_NAMED.has(key) && read(http, key) !== undefined) other.push(key)
    return {
        icm: "names",
        headers: names(read(http, "headers")),
        query: names(read(http, "query")),
        body: names(read(http, "body")),
        other,
    }
}

/**
 * The allowlist projection (CP-ctx-081 §4.3). Iterates `Object.keys(request)`, the order `JSON.stringify` uses, and
 * skips `undefined` values as it does. Kept fields hold Core's value by reference; nothing else is ever iterated.
 */
export function projectRequest(request: unknown, facts: SnapshotFacts | null): Record<string, unknown> {
    // Null prototype: every member is an own data property, so a request field named `__proto__` keeps its
    // treatment marker instead of invoking the inherited prototype setter. JSON.stringify output is unchanged.
    const out: Record<string, unknown> = Object.create(null)
    for (const key of names(request)) {
        const value = read(request, key)
        if (value === undefined) continue
        if (KEPT.has(key)) out[key] = keptValue(key, value)
        else if (key === "model") out[key] = describeModel(value, facts)
        else if (key === "http") out[key] = describeHttp(value)
        else if (TRANSPORT.has(key)) out[key] = transportValue(key, value)
        else if (key === "providerOptions") out[key] = { icm: "keys", keys: names(value) }
        else out[key] = { icm: "omitted" }
    }
    return out
}

/** One entry per message, in request order, from Core's map for THIS request object (CP-ctx-081 §4.4). A missing
 * map is `available: false` with every entry `null`: sources are never inferred from content or borrowed. */
export function buildSources(messages: unknown, map: SnapshotSourceMap | undefined): SnapshotSources {
    const list: readonly unknown[] = Array.isArray(messages) ? messages : []
    if (!map) return { available: false, rows: list.map(() => null) }
    return {
        available: true,
        rows: list.map((message) => {
            const source = message !== null && typeof message === "object" ? map.get(message) : undefined
            if (!source || typeof source.row !== "string") return null
            return typeof source.item === "number" ? [source.row, source.item] as const : [source.row] as const
        }),
    }
}

/** The file content: one compact serialization, members in the fixed order. */
export function encodeSnapshot(capture: Pick<SnapshotCapture, "header" | "facts" | "sources">, request: unknown): string {
    return JSON.stringify({
        icmSnapshot: SNAPSHOT_FORMAT_VERSION,
        header: capture.header,
        request: projectRequest(request, capture.facts),
        sources: buildSources(read(request, "messages"), capture.sources),
    })
}
