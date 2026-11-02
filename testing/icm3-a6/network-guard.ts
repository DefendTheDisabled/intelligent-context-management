// Author: Associate-GPT 2026-11-01T12:52-06:00
// Edited by: Associate-GPT 2026-11-01T13:46-06:00 — Bind runtime data to an owned nested attempt; native CLI corroboration unchanged.
// Adapted from cp-ocp-083/integrate/network-guard.ts. Accidental-fetch guard,
// NOT an OS/network sandbox: node:http, raw sockets and WebSocket are not covered.
import assert from "node:assert/strict"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const env = process.env
export function attemptPath(container: string, directory: string): string {
    const base = path.win32.resolve(container), full = path.win32.resolve(directory), label = path.win32.basename(full)
    assert.match(base, /^C:\\ai-work\\testing\\_test-runs\\icm3-m2b-a6-[\w-]+$/i)
    assert.equal(path.win32.dirname(full).toLowerCase(), path.win32.join(base, "runs").toLowerCase(), "A6 attempt must be a direct child of this container's runs directory")
    assert.match(label, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
    assert(!/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(label), "Reserved Windows attempt name")
    return full
}
const container = env.A6_CONTAINER_ROOT!
assert(container && env.A6_ROOT, "Separate A6 container and runDirectory are required")
const root = attemptPath(container, env.A6_ROOT)
const run = env.A6_RUN!
assert.match(run, /^[a-f0-9]{32}$/)
const owner = JSON.parse(readFileSync(path.join(root, "attempt-owner.json"), "utf8"))
assert(owner.schema === "icm3-native-a6-attempt-v1" && owner.containerRoot === container && owner.runDirectory === root)
assert(owner.run === run && owner.database === env.OPENCODE_DB && owner.manifestSha256 === env.A6_MANIFEST_SHA256 && owner.parentOwnerSession)
assert.equal(path.win32.resolve(env.OPENCODE_DB!), path.win32.join(root, "a6-private.db"), "DB must belong to this exact attempt")
const log = (value: unknown) => appendFileSync(path.join(root, "captures", `network-${process.pid}.jsonl`), JSON.stringify(value) + "\n")
const origin = (value?: string) => {
    if (!value) return undefined
    const u = new URL(value)
    assert(u.protocol === "http:" && u.hostname === "127.0.0.1" && u.port && !u.username && !u.password)
    assert.equal(u.pathname, "/")
    return u.origin
}
const provider = origin(env.A6_PROVIDER_ORIGIN)
const core = origin(env.A6_CORE_ORIGIN)
const candidate = env.A6_CANDIDATE!
const cli = env.A6_CANDIDATE_CLI!
const relativeCandidate = path.win32.relative(container, candidate)
assert(relativeCandidate && !relativeCandidate.startsWith("..") && !path.win32.isAbsolute(relativeCandidate), "Candidate must remain in the proved reusable container")
assert.equal(path.win32.resolve(cli), path.win32.join(path.win32.resolve(candidate), "cli.js"))
const executable = (value: string) => path.resolve(value).toLowerCase()
const isCli = process.argv.some((arg) => executable(arg) === executable(cli))
const role = isCli ? "cli" : env.A6_ROLE
let calibrating = role === "core" || role === "driver"
const receiptFile = path.join(root, "launch", `ipc-${env.A6_GENERATION}.json`)
const original = globalThis.fetch
const preconnect = original.preconnect?.bind(original)

// Observe listener creation, not handlers or authority. Only the manifest-frozen
// candidate's stack may publish a CLI origin; no arbitrary loopback exception.
if (role === "core") {
    // Installed before any shell child exists; unlike the supervisor's PID this
    // is the actual serving Core process and is inherited only by its children.
    env.A6_CORE_PID = String(process.pid)
    const serve = Bun.serve.bind(Bun)
    ;(Bun as any).serve = (options: any) => {
        const stack = new Error().stack ?? ""
        const server = serve(options)
        const fromCandidate = stack.toLowerCase().includes(candidate.replaceAll("\\", "/").toLowerCase()) ||
            stack.toLowerCase().includes(candidate.toLowerCase())
        if (fromCandidate && options.hostname === "127.0.0.1" && options.port === 0) {
            assert(!existsSync(receiptFile), "More than one candidate IPC listener in this Core generation")
            writeFileSync(receiptFile, JSON.stringify({ run, root, container, generation: env.A6_GENERATION, pid: process.pid,
                origin: server.url.origin, candidate, cli, serverSha256: env.A6_SERVER_SHA256, observed: "candidate Bun.serve stack" }))
            log({ event: "owned-ipc-listener", origin: server.url.origin, pid: process.pid })
        }
        return server
    }
}

function cliOrigin(): string | undefined {
    if (!isCli || !existsSync(receiptFile)) return undefined
    const r = JSON.parse(readFileSync(receiptFile, "utf8"))
    assert(r.root === root && r.container === container, "IPC receipt belongs to another attempt/container")
    assert(r.run === run && r.generation === env.A6_GENERATION && r.pid === Number(env.A6_CORE_PID), "IPC creator mismatch")
    assert(r.candidate === candidate && r.cli === cli && r.serverSha256 === env.A6_SERVER_SHA256)
    assert(executable(env.ICM_RUNTIME ?? "") === executable(process.execPath))
    assert(executable(env.ICM_CLI ?? "") === executable(cli))
    assert(env.ICM_SHELL_SOURCE === "tool", "A6 exercises native shell-tool source only")
    assert(env.OPENCODE_SESSION_ID && env.OPENCODE_SESSION_ID === env.ICM_SESSION_ID)
    assert(env.OPENCODE_TOOL_CALL_ID && env.OPENCODE_TOOL_CALL_ID === env.ICM_CALL_ID)
    assert(env.ICM_MESSAGE_ID && env.ICM_IPC_TOKEN)
    const ipc = origin(env.ICM_IPC_URL)
    assert.equal(ipc, r.origin)
    return ipc
}

function allowed(url: URL, method: string, connectionOnly = false): boolean {
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password) return false
    if (url.origin === provider) {
        if (connectionOnly) return role === "core" || role === "driver"
        if (role === "core") return (method === "POST" && url.pathname === "/v1/chat/completions") ||
            (method === "GET" && ["/__a6/ping", "/__a6/redirect"].includes(url.pathname))
        if (role === "driver") return url.pathname.startsWith("/__a6/")
    }
    if (role === "driver" && url.origin === core) return connectionOnly || url.pathname.startsWith("/api/")
    if (isCli && !connectionOnly && url.origin === cliOrigin()) return method === "POST" && url.pathname === "/command"
    return false
}

const guarded = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    const okay = allowed(url, method)
    log({ event: "fetch", pid: process.pid, role, url: url.href, method, allowed: okay, intent: calibrating ? "calibration" : "walk" })
    if (!okay) throw new Error("A6_ORIGIN_BLOCKED")
    if (isCli) {
        const request = new Request(input, init)
        assert.equal(request.headers.get("authorization"), `Bearer ${env.ICM_IPC_TOKEN}`)
        const payload = await request.clone().json() as any
        assert.equal(payload.sessionId, env.OPENCODE_SESSION_ID)
        assert.equal(payload.invokerCallId, env.OPENCODE_TOOL_CALL_ID)
        assert.equal(payload.messageID, env.ICM_MESSAGE_ID)
        assert.equal(payload.shellSource, "tool")
        log({ event: "native-cli-source", sessionID: payload.sessionId, messageID: payload.messageID,
            callID: payload.invokerCallId, command: payload.command, origin: url.origin })
    }
    // Even an input Request configured with follow/manual cannot follow a redirect.
    return original(input, { ...init, redirect: "error" })
}, original)
guarded.preconnect = ((url: string | URL, options?: any) => {
    const parsed = new URL(String(url)), okay = allowed(parsed, "GET", true)
    log({ event: "preconnect", pid: process.pid, role, url: parsed.href, allowed: okay, intent: calibrating ? "calibration" : "walk" })
    if (!okay) throw new Error("A6_PRECONNECT_BLOCKED")
    return preconnect?.(url, options)
}) as typeof fetch.preconnect
globalThis.fetch = guarded

// Same selector and fetch path as actual native provider traffic. Wrong port and
// wrong path are confusable negatives, not a blanket nonloopback-only check.
if (role === "core" || role === "driver") {
    assert(provider)
    const headers = { "x-a6-run": run }
    const response = await guarded(provider + "/__a6/ping", { headers })
    assert.equal((await response.json() as any).run, run)
    for (const url of [provider.replace(/:\d+$/, ":1") + "/v1/chat/completions", provider + "/v1/models", "https://a6-negative.invalid/"]) {
        await guarded(url).then(() => assert.fail("confusable network negative accepted"), (e) => assert.equal(e.message, "A6_ORIGIN_BLOCKED"))
    }
    await guarded(provider + "/__a6/redirect", { headers }).then(() => assert.fail("redirect accepted"), (error) => {
        assert.notEqual(error.message, "A6_ORIGIN_BLOCKED", "Redirect control was blocked before testing redirect policy")
        log({ event: "redirect-calibration", rejected: true, error: String(error) })
    })
    assert.throws(() => guarded.preconnect("http://127.0.0.1:1"), /A6_PRECONNECT_BLOCKED/)
    log({ event: "calibrated", ownedPositive: true, wrongOriginRejected: true, modelProbeRejected: true,
        redirectRejected: true, preconnectRejected: true, pid: process.pid, role })
}
calibrating = false

// Source-gated CLI identity is read from Core's actual hook environment above.
// The controller never invents, copies or sends IPC coordinates or bearer tokens.
