// Author: Associate-Opus (ses_e06e963ecffe95injinxJX8EAL) 2026-11-20T07:24-06:00
// CP-ctx-088 native gates: one credential-free loopback fake speaking four protocols, adapted from the A6 fakes
// (testing/icm3-a6final/fixture/fake-provider.ts, 35cab4f3). No model, no forwarding.
//   POST /v1/chat/completions                       OpenAI-compatible chat (SSE)          - the opencode-go route's adapter
//   POST /v1/messages                               Anthropic Messages (SSE)
//   POST /v1/responses   and   GET (WebSocket) /v1/responses   OpenAI Responses: HTTP SSE, and the session WebSocket with
//                                                   `previous_response_id` incremental steps, reconstructed here from the
//                                                   fake's own record of the previous request and its output
//   POST /v1beta/models/<id>:streamGenerateContent  native Gemini (SSE)
// Every request (and every WebSocket frame) is written raw, before parsing, to captures\. Replies come from a FIFO of plans the
// driver queues (/__fx/plan); an empty queue answers with terminal text. Reject mode (/__fx/reject) answers any request whose
// FULL history holds a CP-ctx-088-shaped compress call with the protocol's own 400 invalid-request error, as a backend that
// refused such history would, and consumes no plan.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { appliedShaped, isShaped, wireOf, type Protocol } from "./wire.ts"

const input = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as { captures: string; run: string }
const { captures, run } = input
mkdirSync(captures, { recursive: true })
const FIXTURE_KEY = "fx-fixture-key-not-a-credential"
type Plan = { text?: string; tool?: string; args?: Record<string, unknown>; promptTokens?: number }
const queue: Plan[] = []
let reject = false, serial = 0
/** Over-budget mode (HTTP routes): a request measuring more than `budget` tokens (ceil(bytes/4)) is refused as context_length_exceeded. */
let budget: number | null = null
const entries: any[] = [], rejections: any[] = []
const responses = new Map<string, { input: unknown[]; output: unknown[] }>()
const log = (value: unknown) => appendFileSync(path.join(captures, "provider.jsonl"), JSON.stringify({ at: Date.now(), ...value as object }) + "\n")
const sha = (value: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(value).digest("hex")

function capture(protocol: Protocol | "unknown", raw: Uint8Array | string, extra: Record<string, unknown>) {
    const n = ++serial, filename = `request-${String(n).padStart(4, "0")}.${protocol}.json`
    writeFileSync(path.join(captures, filename), raw)
    return { n, at: Date.now(), filename, bytes: typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength, sha256: sha(raw), protocol, ...extra }
}
/** A plan's `"{{ref:msgNNNN}}"` becomes the enumerate ref `msgNNNN-…` found in the latest tool result that lists one, so an
 * extract-distill target can name the ref ICM actually printed (the fixture never invents a ref). */
function resolveRefs(plan: Plan, protocol: Protocol, body: any): Plan {
    if (!plan.args) return plan
    const text = JSON.stringify(plan.args)
    if (!text.includes("{{ref:")) return plan
    const results = wireOf(protocol, body).results.map((r) => r.text).reverse()
    return { ...plan, args: JSON.parse(text.replace(/\{\{ref:(msg\d+)\}\}/g, (_, label: string) => {
        for (const r of results) { const m = new RegExp(`^\\s*(${label}-[^\\s;]+)`, "m").exec(r); if (m) return m[1]! }
        return `unresolved-${label}`
    })) }
}
function nextPlan(protocol?: Protocol, body?: any): Plan { const plan = queue.shift() ?? { text: "fixture: turn complete" }; return protocol ? resolveRefs(plan, protocol, body) : plan }
function shapedIn(protocol: Protocol, body: any) { return wireOf(protocol, body).calls.filter(isShaped).map((c) => c.callId) }
// Reject mode targets applied shaped calls only (wire.ts appliedShaped); `shaped` in the log lists every C1-shaped call, refused copies included.

// ---- protocol replies -------------------------------------------------------------------------------------------------
const sseLines = (events: { type: string; [k: string]: unknown }[], named = true) => new Response(events.map((e) =>
    (named ? `event: ${e.type}\n` : "") + `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
function chatReply(n: number, body: any, plan: Plan) {
    const common = { id: `chatcmpl-fx-${n}`, created: Math.floor(Date.now() / 1000), model: body.model }
    const prompt = plan.promptTokens ?? 10000, usage = { prompt_tokens: prompt, completion_tokens: 16, total_tokens: prompt + 16 }
    const calls = plan.tool ? [{ index: 0, id: `call_fx_${n}`, type: "function", function: { name: plan.tool, arguments: JSON.stringify(plan.args ?? {}) } }] : []
    const finish = calls.length ? "tool_calls" : "stop"
    const chunk = (delta: unknown, reason: string | null) => `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`
    return new Response(chunk(calls.length ? { role: "assistant", tool_calls: calls } : { role: "assistant", content: plan.text ?? "ok" }, null) + chunk({}, finish) +
        `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", choices: [], usage })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
}
function anthropicReply(n: number, body: any, plan: Plan) {
    const block = plan.tool ? { type: "tool_use", id: `toolu_fx_${n}`, name: plan.tool, input: {} } : { type: "text", text: "" }
    const delta = plan.tool ? { type: "input_json_delta", partial_json: JSON.stringify(plan.args ?? {}) } : { type: "text_delta", text: plan.text ?? "ok" }
    return sseLines([
        { type: "message_start", message: { id: `msg_fx_${n}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null,
            usage: { input_tokens: plan.promptTokens ?? 10000, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: block },
        { type: "content_block_delta", index: 0, delta },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: plan.tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 16 } },
        { type: "message_stop" },
    ])
}
function responsesEvents(n: number, body: any, plan: Plan) {
    const id = `resp_fx_${n}`
    const item = plan.tool ? { type: "function_call", id: `fc_fx_${n}`, call_id: `call_fx_${n}`, name: plan.tool, arguments: JSON.stringify(plan.args ?? {}), status: "completed" }
        : { type: "message", id: `msg_fx_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: plan.text ?? "ok", annotations: [] }] }
    const prompt = plan.promptTokens ?? 10000
    const base = { id, object: "response", created_at: Math.floor(Date.now() / 1000), model: body.model }
    return { id, output: [item], events: [
        { type: "response.created", sequence_number: 0, response: { ...base, status: "in_progress", output: [] } },
        { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...item, ...(plan.tool ? { arguments: "" } : { content: [] }), status: "in_progress" } },
        { type: "response.output_item.done", sequence_number: 2, output_index: 0, item },
        { type: "response.completed", sequence_number: 3, response: { ...base, status: "completed", output: [item],
            usage: { input_tokens: prompt, input_tokens_details: { cached_tokens: 0 }, output_tokens: 16, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: prompt + 16 } } },
    ] }
}
function geminiReply(n: number, body: any, plan: Plan, model: string) {
    const part = plan.tool ? { functionCall: { id: `call_fx_${n}`, name: plan.tool, args: plan.args ?? {} } } : { text: plan.text ?? "ok" }
    const prompt = plan.promptTokens ?? 10000
    return sseLines([{ type: "chunk", candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: 16, totalTokenCount: prompt + 16 }, modelVersion: model, responseId: `gem_fx_${n}` }]
        .map(({ type: _t, ...rest }) => rest as any), false)
}
function rejection(protocol: Protocol, n: number, ids: string[]) {
    const message = `Invalid request: history tool call ${ids.join(",")} input does not match the tool's input schema (fixture rejection of a CP-ctx-088 applied_as-shaped call, request ${n})`
    if (protocol === "anthropic-messages") return Response.json({ type: "error", error: { type: "invalid_request_error", message: `messages: tool_use.input: ${message}` } }, { status: 400 })
    if (protocol === "gemini") return Response.json({ error: { code: 400, message: `contents[].parts[].function_call.args: ${message}`, status: "INVALID_ARGUMENT" } }, { status: 400 })
    return Response.json({ error: { message: `function_call.arguments: ${message}`, type: "invalid_request_error", param: "input", code: "invalid_request_error" } }, { status: 400 })
}

// ---- server ----------------------------------------------------------------------------------------------------------
const server = Bun.serve<{ sessionID: string | null; connection: number }>({
    hostname: "127.0.0.1", port: 0, idleTimeout: 255, maxRequestBodySize: 32 * 1024 * 1024,
    async fetch(request, srv) {
        const url = new URL(request.url)
        if (url.pathname.startsWith("/__fx/")) {
            if (request.headers.get("x-fx-run") !== run) return new Response("Wrong run", { status: 403 })
            if (url.pathname === "/__fx/ping") return Response.json({ run, pid: process.pid })
            if (url.pathname === "/__fx/state") return Response.json({ serial, queued: queue.length, reject, entries, rejections })
            if (url.pathname === "/__fx/plan" && request.method === "POST") {
                const value = await request.json() as { plans: Plan[]; replace?: boolean }
                if (value.replace) queue.length = 0
                queue.push(...value.plans); log({ event: "plan", count: value.plans.length, queued: queue.length })
                return Response.json({ ok: true, queued: queue.length })
            }
            if (url.pathname === "/__fx/reject" && request.method === "POST") {
                reject = Boolean((await request.json() as any).enabled); log({ event: "reject-mode", reject })
                return Response.json({ ok: true, reject })
            }
            if (url.pathname === "/__fx/budget" && request.method === "POST") {
                const limit = (await request.json() as any).limit; budget = typeof limit === "number" ? limit : null; log({ event: "budget-mode", budget })
                return Response.json({ ok: true, budget })
            }
            return new Response("Unknown fixture route", { status: 404 })
        }
        const sessionID = request.headers.get("x-opencode-session-id")
        if (url.pathname === "/v1/responses" && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
            const ok = srv.upgrade(request, { data: { sessionID, connection: ++serial } })
            log({ event: "ws-upgrade", sessionID, ok, beta: request.headers.get("openai-beta"), authIsFixture: request.headers.get("authorization") === `Bearer ${FIXTURE_KEY}` })
            return ok ? undefined : new Response("upgrade failed", { status: 400 })
        }
        const raw = new Uint8Array(await request.arrayBuffer())
        const protocol: Protocol | undefined = request.method !== "POST" ? undefined : url.pathname === "/v1/chat/completions" ? "openai-chat" :
            url.pathname === "/v1/messages" ? "anthropic-messages" : url.pathname === "/v1/responses" ? "openai-responses" :
            /^\/v1beta\/models\/[^/]+:streamGenerateContent$/.test(url.pathname) ? "gemini" : undefined
        const entry = capture(protocol ?? "unknown", raw, { path: url.pathname, query: url.search, sessionID, transport: "http" })
        if (!protocol) { log({ event: "unexpected-route", ...entry }); entries.push({ ...entry, unexpected: true }); return Response.json({ error: { message: "fixture: unexpected route" } }, { status: 404 }) }
        if (protocol === "anthropic-messages" && request.headers.get("x-api-key") !== FIXTURE_KEY) return Response.json({ error: { message: "fixture key required" } }, { status: 401 })
        const body = JSON.parse(new TextDecoder().decode(raw))
        const shaped = shapedIn(protocol, body), target = appliedShaped(protocol, body)
        const record = { ...entry, model: body.model ?? url.pathname, shaped, appliedShaped: target, mode: "full" }
        if (reject && target.length) { rejections.push(record); entries.push({ ...record, rejected: true }); log({ event: "rejected", ...record }); return rejection(protocol, entry.n, target) }
        const measured = Math.ceil(raw.byteLength / 4)
        if (budget !== null && measured > budget) {
            const over = { ...record, rejected: true, overBudget: true, measured }; rejections.push(over); entries.push(over); log({ event: "over-budget", ...over })
            return Response.json({ error: { message: `This model's maximum context length is ${budget} tokens. However, your messages resulted in ${measured} tokens. (fixture over-budget refusal, request ${entry.n})`,
                type: "invalid_request_error", param: "messages", code: "context_length_exceeded" } }, { status: 400 })
        }
        // Usage tracks the request's size (about four bytes per token) unless a plan states it, so ICM sees real growth.
        const plan = { promptTokens: Math.ceil(raw.byteLength / 4), ...nextPlan(protocol, body) }
        entries.push({ ...record, plan }); log({ event: "accepted", ...record, plan })
        if (protocol === "openai-chat") return chatReply(entry.n, body, plan)
        if (protocol === "anthropic-messages") return anthropicReply(entry.n, body, plan)
        if (protocol === "gemini") return geminiReply(entry.n, body, plan, decodeURIComponent(url.pathname.split("/").at(-1)!.split(":")[0]))
        const made = responsesEvents(entry.n, body, plan)
        responses.set(made.id, { input: body.input ?? [], output: made.output })
        return sseLines(made.events)
    },
    websocket: {
        message(ws, message) {
            const text = typeof message === "string" ? message : new TextDecoder().decode(message)
            const entry = capture("openai-responses", text, { path: "/v1/responses", sessionID: ws.data.sessionID, transport: "websocket", connection: ws.data.connection })
            let frame: any
            try { frame = JSON.parse(text) } catch { ws.send(JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", message: "fixture: bad frame" } })); return }
            const previous = typeof frame.previous_response_id === "string" ? responses.get(frame.previous_response_id) : undefined
            const mode = frame.previous_response_id === undefined ? "full" : "incremental"
            if (mode === "incremental" && !previous) {
                log({ event: "previous-not-found", ...entry })
                ws.send(JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", code: "previous_response_not_found", message: "fixture: previous response not found" } }))
                return
            }
            const fullInput = mode === "incremental" ? [...previous!.input, ...previous!.output, ...(frame.input ?? [])] : frame.input ?? []
            writeFileSync(path.join(captures, entry.filename.replace(/\.json$/, ".full-input.json")), JSON.stringify(fullInput))
            const shaped = shapedIn("openai-responses", { input: fullInput }), target = appliedShaped("openai-responses", { input: fullInput })
            const record = { ...entry, model: frame.model, shaped, appliedShaped: target, mode, previousResponseID: frame.previous_response_id ?? null, deltaItems: (frame.input ?? []).length, fullItems: fullInput.length }
            if (reject && target.length) {
                rejections.push(record); entries.push({ ...record, rejected: true }); log({ event: "rejected", ...record })
                ws.send(JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", code: "invalid_request_error", param: "input",
                    message: `Invalid 'input[]' function_call.arguments: fixture rejection of a CP-ctx-088 applied_as-shaped call (${target.join(",")}, request ${entry.n})` } }))
                return
            }
            const plan = { promptTokens: Math.ceil((text.length + JSON.stringify(fullInput).length - JSON.stringify(frame.input ?? []).length) / 4), ...nextPlan("openai-responses", { input: fullInput }) }
            entries.push({ ...record, plan }); log({ event: "accepted", ...record, plan })
            const made = responsesEvents(entry.n, frame, plan)
            responses.set(made.id, { input: fullInput, output: made.output })
            for (const event of made.events) ws.send(JSON.stringify(event))
        },
        open(ws) { log({ event: "ws-open", connection: ws.data.connection, sessionID: ws.data.sessionID }) },
        close(ws, code) { log({ event: "ws-close", connection: ws.data.connection, code }) },
    },
})
console.log(`FX_PROVIDER_READY ${JSON.stringify({ origin: server.url.origin, pid: process.pid, run })}`)
// The orchestrator closes stdin to stop the fake.
void (async () => { for await (const _ of Bun.stdin.stream()) { /* no command channel */ } server.stop(true); process.exit(0) })()
