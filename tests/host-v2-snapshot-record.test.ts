/**
 * CP-ctx-081: the ICM 3.x snapshot record - allowlist redaction (T-1, T-1n), content bytes (T-2), the model
 * descriptor (T-3) and per-occurrence sources (T-4), on requests built with Core's own constructors.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { createRequire, syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { tmpdir } from "node:os"
import * as AI from "@opencode/ai/effect"
import { OpenAICompatible } from "@opencode/ai/providers"
import {
    SNAPSHOT_CONTENT_FIELDS,
    buildSources,
    describeModel,
    encodeSnapshot,
    projectRequest,
    reduceBaseURL,
    snapshotFacts,
    type SnapshotCapture,
    type SnapshotFacts,
    type SnapshotHeader,
} from "../lib/host/v2/snapshot-record"
import { Logger } from "../lib/logger"
import { createSnapshotPublicationNames } from "../lib/log-paths"

const MARKER = "ZZPLANTEDSECRETZZ"
const header = (messages: number): SnapshotHeader => ({
    sessionID: "ses_snap081",
    assistantMessageID: "msg_snap081",
    attempt: 0,
    revision: 7,
    capture: { mode: "all", reasons: [] },
    phase: null,
    figure: { state: "pending" },
    floor: null,
    messages,
})
const facts: SnapshotFacts = snapshotFacts({
    model: { providerID: "compat", id: "gpt-test", variant: "high" },
    apiModelID: "gpt-test-api",
    capacity: { context: 400_000, input: 272_000, output: 128_000, auto: false, ceiling: 272_000 },
})

/** A request Core's own constructors build: classes, a tool call and its result, media (base64 and bytes), a
 * request-only tail message without an ID, tools and a tool choice; credentials planted in every container
 * CP-ctx-081 §2.3 names that Core itself emits. */
function coreRequest(marker = MARKER) {
    const model = OpenAICompatible.model("gpt-test", {
        apiKey: `${marker}-apikey`,
        baseURL: `https://user${marker}:pw${marker}@example.test/v1/chat-base?key=${marker}q#frag${marker}`,
        headers: { "x-route": `${marker}-route-header` },
        provider: "compat",
    } as any)
    const messages = [
        AI.Message.make({ id: "msg_user", role: "user", content: [AI.Message.text("read the file")] } as any),
        AI.Message.make({
            id: "msg_asst",
            role: "assistant",
            content: [AI.Message.text("calling"), { type: "tool-call", id: "call_1", name: "read", input: { path: "a.md" } }],
        } as any),
        AI.Message.tool({ id: "call_1", name: "read", result: { type: "text", value: "file body\nline two" } } as any),
        AI.Message.user([
            AI.Message.text("see this"),
            AI.Message.media(AI.Media.base64("aGVsbG8=", "image/png") as any),
            AI.Message.media(AI.Media.bytes(new Uint8Array([1, 2, 3]), "image/png") as any),
        ]),
        AI.Message.user("request-only tail notice: \u00e9\u2014\ud83d\ude00 \"quoted\" \\ back"),
    ]
    return new AI.LLMRequest({
        model,
        system: [{ type: "text", text: "system prompt" }],
        messages,
        tools: [AI.ToolDefinition.make({ name: "read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } } as any)],
        toolChoice: AI.ToolChoice.make("auto" as any),
        generation: { maxTokens: 1000, temperature: 0.2 },
        providerOptions: { openai: { reasoningEffort: "high", secretKey: `${marker}-provider-option` } },
        http: {
            headers: { authorization: `Bearer ${marker}-http-header`, "x-session": "s" },
            query: { key: `${marker}-http-query` },
            body: { extra: `${marker}-http-body`, nested: { deep: marker } },
            timeout: 1000,
        },
        metadata: { note: `${marker}-metadata` },
    } as any)
}

/** The same request as a plain object, with credentials planted where Core does not emit them today: an
 * enumerable third-party `auth`, an OBJECT-valued `route.headers` (a function at the pin, so robustness coverage
 * only), `route.endpoint.query`, `route.defaults.http`, `model.defaults.http`, and an unknown top-level field. */
function plantedEverywhere(marker = MARKER) {
    const core = coreRequest(marker) as any
    const model = JSON.parse(JSON.stringify(core.model))
    model.route.auth = { apiKey: `${marker}-third-party-auth` }
    model.route.headers = { authorization: `${marker}-route-headers-object` }
    model.route.endpoint.query = { key: `${marker}-endpoint-query` }
    model.route.defaults.http = { ...model.route.defaults.http, query: { k: `${marker}-route-defaults-query` }, body: { b: `${marker}-route-defaults-body` } }
    model.defaults = { http: { headers: { authorization: `${marker}-model-defaults-http` } } }
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(core)) out[key] = key === "model" ? model : core[key]
    out.futureField = { token: `${marker}-future-field` }
    return out
}

const capture = (request: any, extra: Partial<SnapshotCapture> = {}): Pick<SnapshotCapture, "header" | "facts" | "sources"> => ({
    header: header(Array.isArray(request.messages) ? request.messages.length : 0),
    facts,
    sources: undefined,
    ...extra,
})
const leaks = (bytes: string, marker = MARKER) => bytes.includes(marker)

function deepFreeze<T>(value: T, seen = new Set<unknown>()): T {
    if (value === null || typeof value !== "object" || seen.has(value)) return value
    seen.add(value)
    if (ArrayBuffer.isView(value)) return value // typed arrays cannot be frozen; never written to
    for (const key of Object.keys(value)) deepFreeze((value as any)[key], seen)
    return Object.freeze(value)
}

test("T-1 positive control: the planted markers are present in Core's own serialization of the request", () => {
    assert.ok(JSON.stringify(coreRequest()).split(MARKER).length - 1 >= 9, "Core's request carries the planted values")
    const planted = JSON.stringify(plantedEverywhere())
    for (const label of ["third-party-auth", "route-headers-object", "endpoint-query", "route-defaults-query", "route-defaults-body",
        "model-defaults-http", "future-field", "http-header", "http-query", "http-body", "provider-option", "metadata", "route-header"])
        assert.ok(planted.includes(`${MARKER}-${label}`), `planted ${label}`)
})

test("T-1: no planted credential appears in the capture, and every non-kept field shows its icm treatment", () => {
    for (const request of [coreRequest(), plantedEverywhere()]) {
        const bytes = encodeSnapshot(capture(request), request)
        assert.equal(leaks(bytes), false, bytes.slice(bytes.indexOf(MARKER) - 200, bytes.indexOf(MARKER) + 50))
        const written = JSON.parse(bytes).request
        for (const key of Object.keys(request)) {
            const value = (request as any)[key]
            if (value === undefined) continue
            if (SNAPSHOT_CONTENT_FIELDS.includes(key)) assert.equal(JSON.stringify(written[key]), JSON.stringify(value), key)
            else assert.ok(["descriptor", "names", "keys", "omitted"].includes(written[key]?.icm), `${key} shows its treatment`)
        }
        assert.deepEqual(written.metadata, { icm: "omitted" })
        assert.deepEqual(written.providerOptions, { icm: "keys", keys: ["openai"] })
        assert.deepEqual(written.http, { icm: "names", headers: ["authorization", "x-session"], query: ["key"], body: ["extra", "nested"], other: ["timeout"] })
        if ("futureField" in request) assert.deepEqual(written.futureField, { icm: "omitted" })
    }
})

test("T-1n: the same check reports each leaking projection mutant", () => {
    const request = plantedEverywhere()
    const mutants: Record<string, (r: any) => string> = {
        "model passed through whole": (r) => JSON.stringify({ icmSnapshot: 1, header: header(5), request: { ...projectRequest(r, facts), model: r.model }, sources: {} }),
        "http values kept": (r) => JSON.stringify({ icmSnapshot: 1, header: header(5), request: { ...projectRequest(r, facts), http: r.http }, sources: {} }),
        "unknown field passed through": (r) => JSON.stringify({ icmSnapshot: 1, header: header(5), request: { ...projectRequest(r, facts), futureField: r.futureField }, sources: {} }),
    }
    for (const [name, mutant] of Object.entries(mutants)) assert.equal(leaks(mutant(request)), true, `${name} is detected`)
    assert.equal(leaks(encodeSnapshot(capture(request), request)), false, "the real projection is clean")
})

/** Assembled independently of the encoder: kept fields from the ORIGINAL values' own serialization; transformed
 * fields as literally expected objects. */
function expectedBytes(request: any, transformed: Record<string, unknown>, expectedHeader: SnapshotHeader, expectedSources: unknown) {
    const members = Object.keys(request)
        .filter((key) => request[key] !== undefined)
        .map((key) => `${JSON.stringify(key)}:${SNAPSHOT_CONTENT_FIELDS.includes(key) ? JSON.stringify(request[key]) : JSON.stringify(transformed[key])}`)
    return `{"icmSnapshot":1,"header":${JSON.stringify(expectedHeader)},"request":{${members.join(",")}},"sources":${JSON.stringify(expectedSources)}}`
}

test("T-2: the written bytes equal an independently assembled record; the request is not mutated (deep-frozen)", async () => {
    const request = deepFreeze(coreRequest()) as any
    const before = JSON.stringify(request)
    const sources = new Map<object, { row: string; item?: number }>([
        [request.messages[0], { row: "msg_user" }],
        [request.messages[1], { row: "msg_asst" }],
        [request.messages[2], { row: "msg_asst", item: 1 }],
        [request.messages[3], { row: "ctx_carrier" }],
    ])
    const transformed = {
        model: {
            icm: "descriptor", provider: "compat", id: "gpt-test",
            ref: { providerID: "compat", id: "gpt-test", variant: "high" }, apiModelID: "gpt-test-api",
            route: { id: "openai-compatible-chat", protocol: "openai-chat", transport: "http-json", baseURL: "https://example.test/v1/chat-base" },
            limits: { context: 400_000, input: 272_000, output: 128_000 },
        },
        http: { icm: "names", headers: ["authorization", "x-session"], query: ["key"], body: ["extra", "nested"], other: ["timeout"] },
        providerOptions: { icm: "keys", keys: ["openai"] },
        metadata: { icm: "omitted" },
    }
    const expected = expectedBytes(request, transformed, header(5), {
        available: true, rows: [["msg_user"], ["msg_asst"], ["msg_asst", 1], ["ctx_carrier"], null],
    })
    // Through the real logger and publication: the file's bytes, not a parse of them.
    const dir = await mkdtemp(join(tmpdir(), "icm-snap081-t2-"))
    try {
        const log = new Logger(false, "all", false)
        ;(log as any).logDir = dir
        const names = createSnapshotPublicationNames(new Date(Date.UTC(2026, 10, 7, 12, 0, 0, 0)))
        await log.savePreparedRequest("ses_snap081", request, { names, header: header(5), facts, sources })
        const written = await readFile(join(dir, "context", "ses_snap081", names.finalName), "utf8")
        assert.equal(written, expected)
        assert.deepEqual(await readdir(join(dir, "context", "ses_snap081")), [names.finalName], "no .part left")
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
    assert.equal(JSON.stringify(request), before, "the request is unchanged")
    // Negative controls: the comparison detects a byte-different but value-equal encoding, and a reordering.
    const encoded = encodeSnapshot({ header: header(5), facts, sources }, request)
    assert.equal(encoded, expected)
    const at = encoded.indexOf("read the file")
    const escaped = encoded.slice(0, at) + encoded.slice(at).replace("a", "\\u0061")
    assert.deepEqual(JSON.parse(escaped), JSON.parse(encoded), "the mutant is value-equal")
    assert.notEqual(escaped, expected, "a \\u0061 mutant fails the byte comparison")
    const reordered = JSON.stringify({ icmSnapshot: 1, header: header(5), request: Object.fromEntries(Object.entries(projectRequest(request, facts)).reverse()), sources: buildSources(request.messages, sources) })
    assert.notEqual(reordered, expected, "a reordering mutant fails the byte comparison")
})

test("T-3: the descriptor reads only named string or number values, by name, and never walks the model", () => {
    const touched: string[] = []
    const watch = (value: Record<string, unknown>, path: string): any => new Proxy(value, {
        get(target, key) {
            touched.push(`${path}.${String(key)}`)
            const inner = (target as any)[key]
            return inner !== null && typeof inner === "object" ? watch(inner, `${path}.${String(key)}`) : inner
        },
        ownKeys() { throw new Error(`walked ${path}`) },
        getOwnPropertyDescriptor() { throw new Error(`described ${path}`) },
    })
    const model = watch({
        id: { nested: MARKER }, provider: 42, secret: MARKER,
        route: { id: "r", protocol: Infinity, transport: { id: "t", token: MARKER }, endpoint: { baseURL: "not a url", query: { k: MARKER } }, auth: { k: MARKER } },
    }, "model")
    const described = describeModel(model, null)
    assert.deepEqual(described, {
        icm: "descriptor", provider: 42, id: null, ref: null, apiModelID: null,
        route: { id: "r", protocol: null, transport: "t", baseURL: null }, limits: null,
    })
    assert.deepEqual([...new Set(touched)].sort(), [
        "model.id", "model.provider", "model.route", "model.route.endpoint", "model.route.endpoint.baseURL",
        "model.route.id", "model.route.protocol", "model.route.transport", "model.route.transport.id",
    ])
    assert.equal(reduceBaseURL("https://u:p@host.test:8443/a/b?x=1#f"), "https://host.test:8443/a/b")
    assert.equal(reduceBaseURL(42), null)
    assert.equal(describeModel(undefined, facts).route.id, null, "a missing model reads as null")
    assert.deepEqual(snapshotFacts({}), { ref: { providerID: null, id: null, variant: null }, apiModelID: null, limits: { context: null, input: null, output: null } })
})

test("T-4: sources are per ordered occurrence from Core's map, never inferred from content", () => {
    const a = { role: "user", content: [{ type: "text", text: "same" }] }
    const b = { role: "user", content: [{ type: "text", text: "same" }] }
    const tool = { role: "tool", content: [] }
    const tail = { role: "user", content: [{ type: "text", text: "tail" }] }
    const map = new Map<object, { row: string; item?: number }>([[a, { row: "msg_a" }], [b, { row: "msg_b" }], [tool, { row: "msg_t", item: 2 }]])
    assert.deepEqual(buildSources([a, b, tool, tail, a], map), {
        available: true, rows: [["msg_a"], ["msg_b"], ["msg_t", 2], null, ["msg_a"]],
    })
    assert.deepEqual(buildSources([a, b], undefined), { available: false, rows: [null, null] })
    assert.deepEqual(buildSources(undefined, map), { available: true, rows: [] })
})

test("T-1 (review F5): an own `__proto__` request field keeps its omission marker and never its value", () => {
    const request = JSON.parse(`{"messages":[],"__proto__":{"secret":"${MARKER}"}}`)
    assert.ok(Object.prototype.hasOwnProperty.call(request, "__proto__"), "the fixture has an own __proto__ field")
    const projected = projectRequest(request, null)
    assert.ok(Object.prototype.hasOwnProperty.call(projected, "__proto__"), "the field is kept as an own member")
    const bytes = encodeSnapshot({ header: header(0), facts: null, sources: undefined }, request)
    assert.ok(!bytes.includes(MARKER), "its value is not written")
    assert.deepEqual(Object.keys(JSON.parse(bytes).request), ["messages", "__proto__"])
    assert.ok(bytes.includes(`"request":{"messages":[],"__proto__":{"icm":"omitted"}}`), bytes)
})

test("T-8 (publication): a preexisting final name leaves it untouched; a failed .part removal after a successful link keeps the valid final file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "icm-snap081-t8-"))
    const errors: string[] = []
    const original = console.error
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")) }
    try {
        const request = { messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] }
        const log = new Logger(false, "all", false)
        ;(log as any).logDir = dir
        const contextDir = join(dir, "context", "ses_t8")
        // Collision: the logged name exists already; the new capture is not written over it.
        const names = createSnapshotPublicationNames(new Date(Date.UTC(2026, 10, 7, 13, 0, 0, 0)))
        await log.savePreparedRequest("ses_t8", request, { names, header: header(1), facts: null, sources: undefined })
        const first = await readFile(join(contextDir, names.finalName), "utf8")
        await log.savePreparedRequest("ses_t8", { messages: [] }, { names, header: header(0), facts: null, sources: undefined })
        assert.equal(await readFile(join(contextDir, names.finalName), "utf8"), first, "the earlier file is kept")
        assert.ok(errors.some((line) => line.includes("snapshot publication skipped")), "one collision report")
        // A .part removal failing after the link: the final file exists and is valid, and the failure is reported.
        // The logger's `unlink` binding is the builtin's, so the fault is injected there (syncBuiltinESMExports).
        const later = createSnapshotPublicationNames(new Date(Date.UTC(2026, 10, 7, 13, 0, 1, 0)))
        const require = createRequire(import.meta.url)
        const fsp = require("fs/promises")
        const realUnlink = fsp.unlink
        let injected = 0
        fsp.unlink = async (path: string) => {
            if (String(path).endsWith(later.partName)) {
                injected++
                throw Object.assign(new Error("injected .part removal failure"), { code: "EBUSY" })
            }
            return realUnlink(path)
        }
        syncBuiltinESMExports()
        try {
            await log.savePreparedRequest("ses_t8", request, { names: later, header: header(1), facts: null, sources: undefined })
        } finally {
            fsp.unlink = realUnlink
            syncBuiltinESMExports()
        }
        assert.equal(injected, 1, "the producer's .part removal ran and failed")
        const published = await readFile(join(contextDir, later.finalName), "utf8")
        assert.equal(JSON.parse(published).icmSnapshot, 1, "the final file exists and is valid (no rollback deletion)")
        assert.ok((await readdir(contextDir)).includes(later.partName), "the unremoved .part is left, never consumed")
        assert.ok(errors.some((line) => line.includes("injected .part removal failure")), "the failure is reported")
    } finally {
        console.error = original
        await rm(dir, { recursive: true, force: true })
    }
})
