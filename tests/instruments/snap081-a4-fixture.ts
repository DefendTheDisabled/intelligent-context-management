/**
 * CP-ctx-081 T-2/T-1 on a real ICM 3.x final request (the A4 fixture shape), outside the default suite because
 * the fixture is a 3.7 MB owner-venue file, not a repository asset. Read-only; prints one JSON receipt and exits
 * nonzero on any failure.
 *
 *   node --import tsx tests/instruments/snap081-a4-fixture.ts <final-request.json>
 *
 * The checker is independent of the code under test (implementation review F3): the expected record and the
 * strings a record may contain are both derived from the ORIGINAL request through the CP's allowlist (section
 * 4.3), restated here; `projectRequest` is never consulted. Checks: (1) the encoded bytes equal that expected
 * record; (2) no string value held only by a non-kept field (model graph, http, providerOptions, unknown fields)
 * appears in the record, other than the descriptor's named values and the names and keys the contract keeps;
 * (3) the encoder does not mutate the request. Before trusting (1) and (2) on the fixture, a self-check plants
 * markers in http, the route defaults and an unknown top-level field of a copy, and requires the real encoder to
 * pass while three pass-through mutants (whole model, whole http, unknown field) are each caught.
 */
import { readFileSync } from "node:fs"
import { performance } from "node:perf_hooks"
import { encodeSnapshot, type SnapshotHeader } from "../../lib/host/v2/snapshot-record"

// CP-ctx-101 C4 adds the top-level generation settings of the v2.4.3 request (GENERATION_KEYS).
const KEPT = ["system", "messages", "tools", "toolChoice", "generation", "maxTokens", "temperature", "topP", "topK",
    "frequencyPenalty", "presencePenalty", "seed", "stop", "cache", "promptCacheKey"]

const path = process.argv[2]
if (!path) throw new Error("usage: snap081-a4-fixture.ts <final-request.json>")
const fixture = JSON.parse(readFileSync(path, "utf8"))
const headerFor = (request: any): SnapshotHeader => ({
    sessionID: "ses_fixture", assistantMessageID: "msg_fixture", attempt: 0, revision: 1,
    capture: { mode: "all", reasons: [] }, phase: null, figure: { state: "none" }, floor: null,
    messages: request.messages.length,
})

// --- The CP's allowlist, restated from the original input -------------------------------------------------
const isPlain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const keysOf = (value: unknown) => (isPlain(value) ? Object.keys(value) : [])
const scalar = (value: unknown) => (typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) ? value : null)
const reduced = (value: unknown) => {
    if (typeof value !== "string") return null
    try {
        const url = new URL(value)
        return `${url.protocol}//${url.host}${url.pathname}`
    } catch {
        return null
    }
}
function expectedMember(key: string, value: any): unknown {
    if (KEPT.includes(key)) return value
    if (key === "model") {
        const route = value?.route
        return {
            icm: "descriptor", provider: scalar(value?.provider), id: scalar(value?.id), ref: null, apiModelID: null,
            route: { id: scalar(route?.id), protocol: scalar(route?.protocol), transport: scalar(route?.transport?.id), baseURL: reduced(route?.endpoint?.baseURL) },
            limits: null,
        }
    }
    if (key === "http") {
        return { icm: "names", headers: keysOf(value?.headers), query: keysOf(value?.query), body: keysOf(value?.body),
            other: keysOf(value).filter((name) => !["headers", "query", "body"].includes(name) && value[name] !== undefined) }
    }
    if (key === "providerOptions") return { icm: "keys", keys: keysOf(value) }
    // CP-ctx-101 C4b: the merged request's top-level transport fields.
    if (key === "headers") return { icm: "names", names: keysOf(value) }
    if (key === "includeRaw") return typeof value === "boolean" ? value : { icm: "omitted" }
    if (key === "timeout") {
        const ok = (item: unknown) => item === false || (typeof item === "number" && Number.isFinite(item) && item > 0)
        if (ok(value)) return value
        if (!isPlain(value)) return { icm: "omitted" }
        const entries = Object.entries(value).filter(([, item]) => item !== undefined)
        return entries.every(([name, item]) => ["total", "headers", "chunk"].includes(name) && ok(item))
            ? Object.fromEntries(entries) : { icm: "omitted" }
    }
    return { icm: "omitted" }
}
function expectedRecord(request: any): string {
    const members = Object.keys(request).filter((key) => request[key] !== undefined)
        .map((key) => `${JSON.stringify(key)}:${JSON.stringify(expectedMember(key, request[key]))}`)
    const sources = JSON.stringify({ available: false, rows: request.messages.map(() => null) })
    return `{"icmSnapshot":1,"header":${JSON.stringify(headerFor(request))},"request":{${members.join(",")}},"sources":${sources}}`
}
/** Strings a record may contain from outside the kept fields: descriptor values and kept names, from the input. */
function permitted(request: any): Set<string> {
    const out = new Set<string>()
    const add = (value: unknown) => { if (typeof value === "string") out.add(value) }
    for (const key of Object.keys(request)) {
        out.add(key)
        if (KEPT.includes(key)) continue
        const member = expectedMember(key, request[key]) as any
        if (member.icm === "descriptor") {
            add(member.provider); add(member.id)
            for (const value of Object.values(member.route)) add(value)
        } else if (member.icm === "names") {
            for (const list of [member.headers, member.query, member.body, member.other, member.names]) for (const name of list ?? []) add(name)
        } else if (member.icm === "keys") for (const name of member.keys) add(name)
    }
    for (const word of ["descriptor", "names", "keys", "omitted", "icm"]) out.add(word)
    return out
}

// --- The checker -------------------------------------------------------------------------------------------
const strings = (value: unknown, out: Set<string>) => {
    if (typeof value === "string") out.add(value)
    else if (Array.isArray(value)) for (const item of value) strings(item, out)
    else if (value && typeof value === "object") for (const item of Object.values(value)) strings(item, out)
    return out
}
function check(request: any, encoded: string) {
    const kept = JSON.stringify(Object.fromEntries(KEPT.map((key) => [key, request[key]])))
    const allowed = permitted(request)
    const candidates = new Set<string>()
    for (const key of Object.keys(request)) if (!KEPT.includes(key)) strings(request[key], candidates)
    const leaked: string[] = []
    let checked = 0
    for (const value of candidates) {
        // Values shorter than 4 characters, permitted values, and values the conversation itself holds are not
        // evidence either way.
        if (value.length < 4 || allowed.has(value) || kept.includes(JSON.stringify(value).slice(1, -1))) continue
        checked++
        // A leak is the value as a whole JSON string, or (12+ characters) inside a larger written string that is
        // not one of the permitted names or values (a header NAME may contain a short value).
        const token = JSON.stringify(value)
        const inside = value.length >= 12 && encoded.includes(token.slice(1, -1)) && ![...allowed].some((name) => name.includes(value))
        if (encoded.includes(token) || inside) leaked.push(value.slice(0, 40))
    }
    return { bytesEqual: encoded === expectedRecord(request), checked, leaked }
}
const encode = (request: any) => encodeSnapshot({ header: headerFor(request), facts: null, sources: undefined }, request)

// --- Self-check: planted markers; the real encoder passes, each pass-through mutant is caught ------------------
const PLANT = { http: "ZZ_A4_PLANT_HTTP_ZZ", route: "ZZ_A4_PLANT_ROUTE_ZZ", future: "ZZ_A4_PLANT_FUTURE_ZZ" }
const planted = structuredClone(fixture)
planted.http = { ...(planted.http ?? {}), headers: { ...(planted.http?.headers ?? {}), authorization: `Bearer ${PLANT.http}` } }
planted.model.route.defaults = { ...(planted.model.route.defaults ?? {}), headers: { "x-api-key": PLANT.route } }
planted.futureField = { token: PLANT.future }
const realOnPlanted = encode(planted)
const mutantRecord = (replace: (projected: Record<string, unknown>) => void) => {
    const parsed = JSON.parse(realOnPlanted)
    replace(parsed.request)
    return JSON.stringify(parsed)
}
const mutants = {
    wholeModel: mutantRecord((request) => { request.model = planted.model }),
    wholeHttp: mutantRecord((request) => { request.http = planted.http }),
    unknownPassThrough: mutantRecord((request) => { request.futureField = planted.futureField }),
}
const selfCheck = {
    plantsPresentInInput: Object.values(PLANT).every((marker) => JSON.stringify(planted).includes(marker)),
    realEncoder: check(planted, realOnPlanted),
    mutants: Object.fromEntries(Object.entries(mutants).map(([name, text]) => {
        const result = check(planted, text)
        return [name, { caught: result.leaked.length > 0 && !result.bytesEqual, leaked: result.leaked }]
    })),
}
const selfCheckPassed = selfCheck.plantsPresentInInput && selfCheck.realEncoder.bytesEqual &&
    selfCheck.realEncoder.leaked.length === 0 && Object.values(selfCheck.mutants).every((m) => m.caught)

// --- The fixture itself ------------------------------------------------------------------------------------
const before = JSON.stringify(fixture)
const encoded = encode(fixture)
const result = check(fixture, encoded)

const time = (fn: () => unknown) => {
    for (let i = 0; i < 3; i++) fn()
    const samples: number[] = []
    for (let i = 0; i < 15; i++) {
        const start = performance.now()
        fn()
        samples.push(performance.now() - start)
    }
    samples.sort((a, b) => a - b)
    return Number(samples[7].toFixed(3))
}
const receipt = {
    path,
    requestBytes: Buffer.byteLength(before),
    recordBytes: Buffer.byteLength(encoded),
    messages: fixture.messages.length,
    topLevelFields: Object.keys(fixture),
    selfCheck,
    selfCheckPassed,
    bytesEqual: result.bytesEqual,
    nonKeptStringValuesChecked: result.checked,
    leaked: result.leaked,
    requestUnchanged: JSON.stringify(fixture) === before,
    medianMs: { encodeSnapshot: time(() => encode(fixture)), stringifyRequest: time(() => JSON.stringify(fixture)) },
}
console.log(JSON.stringify(receipt, null, 2))
if (!selfCheckPassed || !result.bytesEqual || result.leaked.length || !receipt.requestUnchanged) process.exitCode = 1
