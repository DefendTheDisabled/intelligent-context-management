// Author: Associate-GPT 2026-11-01T12:52-06:00
// Edited by: Associate-GPT 2026-11-01T20:44-06:00 — One source-recognized context-length rejection; existing 429 retry unchanged; statically checked only.
// Deferred native OpenAI-compatible fixture. cp083 HTTP/SSE precedent plus cp048
// raw-before-parse capture. No provider forwarding, SDK, model or cognition.
import assert from "node:assert/strict"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const input = JSON.parse(readFileSync(process.argv[2]!, "utf8"))
const { root, run } = input as { root: string; run: string; container: string; database: string }
assert.equal(root, process.env.A6_ROOT)
assert.equal(run, process.env.A6_RUN)
assert.equal(input.container, process.env.A6_CONTAINER_ROOT)
assert.equal(input.database, process.env.OPENCODE_DB)
const captures = path.join(root, "captures")
const log = (value: unknown) => appendFileSync(path.join(captures, "provider.jsonl"), JSON.stringify(value) + "\n")
export type Arm = { id: string; story: string; model: string; mode: "ordinary" | "compact" }
export type Reply = { text?: string; tool?: string; args?: Record<string, unknown>; promptTokens?: number; httpError?: 429 | "context-length" }
let arm: Arm | undefined
let serial = 0
const entries: any[] = [], faults: any[] = []
const pending = new Map<number, { resolve: (response: Response) => void; body: any; timer: ReturnType<typeof setTimeout>; arm: Arm }>()
const watchers = new Set<() => void>()
const cancelled = new Set<string>()
const flat = (v: any): string => typeof v === "string" ? v : Array.isArray(v) ? v.map((p) => p?.text ?? "").join("\n") : ""
function latestStory(body: any, run: string): string | undefined {
    const userText = (body.messages ?? []).filter((m: any) => m.role === "user").map((m: any) => flat(m.content)).join("\n")
    return [...userText.matchAll(new RegExp(`A6:${run}:([A-Za-z0-9-]+)(?=\\s|$)`, "g"))].at(-1)?.[1]
}

function fail(detail: string, n?: number): Response {
    const fault = { event: "unexpected", detail, n, at: Date.now() }
    faults.push(fault); log(fault)
    for (const watch of watchers) watch()
    return Response.json({ error: { message: `A6 fixture: ${detail}`, type: "invalid_request_error" } }, { status: 409 })
}
function reply(n: number, plan: Reply) {
    const held = pending.get(n)
    assert(held, "Unknown/already replied request")
    assert(Number.isSafeInteger(plan.promptTokens ?? 10000) && (plan.promptTokens ?? 10000) > 0)
    clearTimeout(held.timer); pending.delete(n)
    log({ event: "reply", n, arm: held.arm, plan, fixtureUsage: true })
    if (plan.httpError === "context-length") {
        held.resolve(Response.json({ error: { message: "A6 controlled context rejection", type: "invalid_request_error", code: "context_length_exceeded" } }, { status: 400 }))
        return
    }
    if (plan.httpError) {
        assert.equal(plan.httpError, 429, "Only bounded scripted retry error is available")
        held.resolve(Response.json({ error: { message: "A6 controlled retry", type: "rate_limit_error", code: "rate_limit_exceeded" } },
            { status: 429, headers: { "retry-after": "0" } }))
        return
    }
    const calls = plan.tool ? [{ index: 0, id: `call_a6_${run.slice(0, 8)}_${n}`, type: "function",
        function: { name: plan.tool, arguments: JSON.stringify(plan.args ?? {}) } }] : []
    const common = { id: `chatcmpl-a6-${n}`, created: Math.floor(Date.now() / 1000), model: held.body.model }
    const usage = { prompt_tokens: plan.promptTokens ?? 10000, completion_tokens: 16, total_tokens: (plan.promptTokens ?? 10000) + 16 }
    const text = plan.text ?? "A6 controlled response"
    const finish = calls.length ? "tool_calls" : "stop"
    if (!held.body.stream) {
        held.resolve(Response.json({ ...common, object: "chat.completion", choices: [{ index: 0,
            message: { role: "assistant", content: calls.length ? null : text,
                ...(calls.length ? { tool_calls: calls.map(({ index, ...call }) => call) } : {}) }, finish_reason: finish }], usage }))
        return
    }
    const chunk = (delta: unknown, reason: string | null) => `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`
    held.resolve(new Response(chunk(calls.length ? { role: "assistant", tool_calls: calls } : { role: "assistant", content: text }, null) +
        chunk({}, finish) + `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", choices: [], usage })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } }))
}

const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 255, maxRequestBodySize: 16 * 1024 * 1024,
    async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname.startsWith("/__a6/")) {
            if (request.headers.get("x-a6-run") !== run) return new Response("Wrong run", { status: 403 })
            if (url.pathname === "/__a6/ping") { log({ event: "guard-owned-positive", run }); return Response.json({ run, pid: process.pid }) }
            if (url.pathname === "/__a6/redirect") { log({ event: "guard-redirect", status: 302 }); return Response.redirect("http://127.0.0.1:1/a6-redirect-must-not-be-followed", 302) }
            if (url.pathname === "/__a6/state") return Response.json({ entries, faults, held: [...pending.keys()], armed: arm })
            if (url.pathname === "/__a6/arm" && request.method === "POST") {
                assert.equal(arm, undefined, "Unconsumed provider arm")
                const next = await request.json() as Arm
                assert(next.id && next.story && ["allow", "refuse", "compact", "floor", "aux"].includes(next.model))
                assert(next.mode === "ordinary" || (next.mode === "compact" && next.model === "aux"))
                arm = next; log({ event: "arm", arm }); return Response.json({ ok: true })
            }
            if (url.pathname === "/__a6/cancel-arm" && request.method === "POST") {
                const value = await request.json() as any
                assert(arm && arm.id === value.id && value.reason === "native compaction became idle without ordinary continuation")
                cancelled.add(arm.id); log({ event: "unused-arm-cancelled", arm, reason: value.reason }); arm = undefined
                for (const watch of watchers) watch()
                return Response.json({ ok: true })
            }
            if (url.pathname === "/__a6/abandon" && request.method === "POST") {
                const value = await request.json() as any
                const proof = JSON.parse(readFileSync(path.join(root, "launch", "restart-proof.json"), "utf8"))
                const heldProof = JSON.parse(readFileSync(path.join(captures, "restart-held.json"), "utf8"))
                const held = pending.get(value.n)
                assert(proof.exited === true && proof.old.pid === heldProof.pid && heldProof.n === value.n && heldProof.run === run)
                assert(held && value.reason === "exact owned Core exit" && !arm)
                clearTimeout(held.timer); pending.delete(value.n)
                log({ event: "captured-request-abandoned-after-proven-core-exit", n: value.n, creator: proof.old, arm: held.arm })
                held.resolve(new Response("Owned fixture Core exited before reply", { status: 499 }))
                return Response.json({ ok: true })
            }
            if (url.pathname === "/__a6/reply" && request.method === "POST") {
                const value = await request.json() as { n: number; plan: Reply }
                reply(value.n, value.plan); return Response.json({ ok: true })
            }
            if (url.pathname === "/__a6/next") {
                const after = Number(url.searchParams.get("after")), id = url.searchParams.get("arm")
                const find = () => entries.find((e) => e.n > after && e.arm?.id === id)
                if (faults.length) return Response.json({ faults }, { status: 409 })
                const found = find(); if (found) return Response.json(found)
                return await new Promise<Response>((resolve) => {
                    const done = (value: Response) => { clearTimeout(timer); watchers.delete(check); resolve(value) }
                    const check = () => { const entry = find(); if (faults.length) done(Response.json({ faults }, { status: 409 })); else if (entry) done(Response.json(entry)); else if (id && cancelled.has(id)) done(Response.json({ cancelled: id })) }
                    const timer = setTimeout(() => done(Response.json({ timeout: true, arm: id }, { status: 408 })), 90000)
                    watchers.add(check); check()
                })
            }
            return new Response("Unknown fixture-control route", { status: 404 })
        }
        // This capture precedes JSON parsing and even story/model validation.
        const n = ++serial, raw = new Uint8Array(await request.arrayBuffer())
        const filename = `request-${String(n).padStart(4, "0")}.raw.json`
        writeFileSync(path.join(captures, filename), raw)
        const sha256 = new Bun.CryptoHasher("sha256").update(raw).digest("hex")
        log({ event: "raw", n, filename, bytes: raw.byteLength, sha256, path: url.pathname, method: request.method,
            encoding: request.headers.get("content-encoding"), at: Date.now() })
        if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") return fail("Unexpected provider route (including model probes)", n)
        if (request.headers.get("content-encoding") && request.headers.get("content-encoding") !== "identity") return fail("Fixture requires encoding:none", n)
        let body: any
        try { body = JSON.parse(new TextDecoder().decode(raw)) } catch { return fail("Malformed JSON", n) }
        if (!arm) return fail("No explicit ordinary/auxiliary expectation", n)
        const current = arm
        if (body.model !== current.model) return fail(`Model ${body.model} does not match ${current.model}`, n)
        const story = latestStory(body, run)
        if (story !== current.story) return fail(`Latest story ${story} does not match ${current.story}`, n)
        // Auxiliary compaction is separate and never silently counted as an ordinary step.
        if (current.mode === "compact" && !(body.messages ?? []).some((m: any) => /summari|compaction|checkpoint/i.test(flat(m.content)))) return fail("Not a compaction-shaped auxiliary request", n)
        arm = undefined
        const entry = { n, at: Date.now(), arm: current, filename, bytes: raw.byteLength, sha256,
            model: body.model, tools: (body.tools ?? []).map((t: any) => t.function?.name), stream: body.stream }
        entries.push(entry); log({ event: "accepted", ...entry })
        const response = new Promise<Response>((resolve) => {
            const timer = setTimeout(() => { pending.delete(n); resolve(fail("Controller did not answer held request", n)) }, 180000)
            pending.set(n, { resolve, body, timer, arm: current })
        })
        for (const watch of watchers) watch()
        return response
    },
    error(error) { return fail(String(error)) },
})
console.log(`A6_PROVIDER_READY ${JSON.stringify({ origin: server.url.origin, pid: process.pid, run })}`)
// Only the creating supervisor closes stdin, after its Core has exited.
void (async () => { for await (const _ of Bun.stdin.stream()) { /* no command channel */ }
    for (const [n, held] of pending) { clearTimeout(held.timer); held.resolve(fail("Provider closed with an unanswered request", n)) }
    server.stop(true); process.exit(faults.length ? 1 : 0)
})()
