/**
 * CP-ctx-081 T-2/T-1 on a real ICM 3.x final request (the A4 fixture shape), outside the default suite because
 * the fixture is a 3.7 MB owner-venue file, not a repository asset. Read-only; prints one JSON receipt.
 *
 *   node --import tsx tests/instruments/snap081-a4-fixture.ts <final-request.json>
 *
 * Checks: (1) the encoded record's bytes equal an independently assembled record, each kept field taken from its
 * own serialization; (2) no string value held only by a non-kept field (model graph, http, providerOptions,
 * metadata, unlisted fields) appears in the record, apart from the descriptor's own named values and the
 * names/keys it keeps; (3) the encoder does not mutate the request. Also reports encode and whole-request
 * stringify timings (median of runs, main thread).
 */
import { readFileSync } from "node:fs"
import { performance } from "node:perf_hooks"
import { SNAPSHOT_CONTENT_FIELDS, encodeSnapshot, projectRequest, type SnapshotHeader } from "../../lib/host/v2/snapshot-record"

const path = process.argv[2]
if (!path) throw new Error("usage: snap081-a4-fixture.ts <final-request.json>")
const request = JSON.parse(readFileSync(path, "utf8"))
const header: SnapshotHeader = {
    sessionID: "ses_fixture", assistantMessageID: "msg_fixture", attempt: 0, revision: 1,
    capture: { mode: "all", reasons: [] }, phase: null, figure: { state: "none" }, floor: null,
    messages: request.messages.length,
}
const before = JSON.stringify(request)
const encoded = encodeSnapshot({ header, facts: null, sources: undefined }, request)

// (1) independent assembly
const projected = projectRequest(request, null)
const members = Object.keys(request)
    .filter((key) => request[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${SNAPSHOT_CONTENT_FIELDS.includes(key) ? JSON.stringify(request[key]) : JSON.stringify(projected[key])}`)
const sources = JSON.stringify({ available: false, rows: request.messages.map(() => null) })
const expected = `{"icmSnapshot":1,"header":${JSON.stringify(header)},"request":{${members.join(",")}},"sources":${sources}}`
const bytesEqual = encoded === expected

// (2) value leak census over non-kept fields
const strings = (value: unknown, out: Set<string>) => {
    if (typeof value === "string") out.add(value)
    else if (Array.isArray(value)) for (const item of value) strings(item, out)
    else if (value && typeof value === "object") for (const item of Object.values(value)) strings(item, out)
    return out
}
const kept = JSON.stringify(Object.fromEntries(SNAPSHOT_CONTENT_FIELDS.map((key) => [key, request[key]])))
const allowedNamed = strings(projected, new Set<string>())
const candidates = new Set<string>()
for (const key of Object.keys(request)) if (!SNAPSHOT_CONTENT_FIELDS.includes(key)) strings(request[key], candidates)
const leaked: string[] = []
let checked = 0
for (const value of candidates) {
    if (value.length < 4 || allowedNamed.has(value) || kept.includes(JSON.stringify(value).slice(1, -1))) continue
    checked++
    // A leak is the value as a whole JSON string, or (12+ characters) inside a larger written string that is not one
    // of the names or descriptor values the record deliberately keeps (a header NAME can contain a short value).
    const token = JSON.stringify(value)
    const inside = value.length >= 12 && encoded.includes(token.slice(1, -1)) && ![...allowedNamed].some((named) => named.includes(value))
    if (encoded.includes(token) || inside) leaked.push(value.slice(0, 40))
}

// timings (main thread, median of 15 after warm-up)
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
    messages: request.messages.length,
    topLevelFields: Object.keys(request),
    treatments: Object.fromEntries(Object.entries(projected).map(([key, value]) => [key, SNAPSHOT_CONTENT_FIELDS.includes(key) ? "kept" : (value as any).icm])),
    bytesEqual,
    nonKeptStringValuesChecked: checked,
    nonKeptStringValues: [...candidates].map((value) => value.slice(0, 40)),
    leaked,
    requestUnchanged: JSON.stringify(request) === before,
    medianMs: { encodeSnapshot: time(() => encodeSnapshot({ header, facts: null, sources: undefined }, request)), stringifyRequest: time(() => JSON.stringify(request)) },
}
console.log(JSON.stringify(receipt, null, 2))
if (!bytesEqual || leaked.length || !receipt.requestUnchanged) process.exitCode = 1
