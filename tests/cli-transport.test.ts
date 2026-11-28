/**
 * The CLI's credentialed request goes only to ICM's own 127.0.0.1 listener, never through an
 * environment proxy (lib/cli-transport.ts). The live arm runs the CLI on the Bun the host uses
 * (ICM_HOST_BUN), because the proxy behaviour under test is Bun's; Node's fetch ignores HTTP_PROXY.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { bypassProxiesForLoopback, loopbackCommandUrl } from "../lib/cli-transport"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const TOKEN = "cli-transport-synthetic-token"

test("cli transport: only an exact http://127.0.0.1:<port> address is accepted, as written", () => {
    assert.equal(loopbackCommandUrl("http://127.0.0.1:4567"), "http://127.0.0.1:4567/command")
    assert.equal(loopbackCommandUrl("http://127.0.0.1:4567/"), "http://127.0.0.1:4567/command")
    assert.equal(loopbackCommandUrl("http://127.0.0.1:80"), "http://127.0.0.1:80/command")
    assert.equal(loopbackCommandUrl("http://127.0.0.1:65535"), "http://127.0.0.1:65535/command")
    for (const refused of [
        "https://127.0.0.1:4567",
        "http://localhost:4567",
        "http://127.0.0.2:4567",
        "http://[::1]:4567",
        "http://example.com:4567",
        "http://127.0.0.1",
        // Spellings a URL parser normalizes to the same destination are refused, not rewritten.
        "http://127.0.0.1.:4567",
        "HTTP://127.0.0.1:4567",
        "http://127.0.0.1:04567",
        "http://127.0.0.1:0",
        "http://127.0.0.1:65536",
        "http://127.0.0.1:4567//",
        " http://127.0.0.1:4567",
        "http://127.0.0.1:4567\n",
        "http://user:pass@127.0.0.1:4567",
        "http://@127.0.0.1:4567",
        "http://127.0.0.1:4567/elsewhere",
        "http://127.0.0.1:4567/?q=1",
        "http://127.0.0.1:4567/#h",
        "127.0.0.1:4567",
        "not a url",
        "",
    ]) {
        assert.equal(loopbackCommandUrl(refused), undefined, refused)
    }
})

test("cli transport: the loopback exemption sets both NO_PROXY spellings to the literal address", () => {
    const env: NodeJS.ProcessEnv = { NO_PROXY: "corp.example,10.0.0.0/8" }
    bypassProxiesForLoopback(env)
    assert.equal(env.NO_PROXY, "127.0.0.1")
    assert.equal(env.no_proxy, "127.0.0.1")
})

interface Listener {
    server: Server
    port: number
    requests: { line: string; authorization?: string }[]
}

async function listen(answer: (request: IncomingMessage, body: string) => [number, string]): Promise<Listener> {
    const requests: Listener["requests"] = []
    const server = createServer((request, response) => {
        let body = ""
        request.on("data", (chunk) => (body += chunk))
        request.on("end", () => {
            requests.push({
                line: `${request.method} ${request.url}`,
                authorization: request.headers.authorization,
            })
            const [status, text] = answer(request, body)
            response.writeHead(status, { "Content-Type": "application/json" })
            response.end(text)
        })
    })
    await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes))
    const address = server.address()
    assert.ok(address && typeof address === "object")
    return { server, port: address.port, requests }
}

function run(bun: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((yes, no) => {
        const child = spawn(bun, args, { cwd: ROOT, env, windowsHide: true })
        let stdout = "",
            stderr = ""
        child.stdout.on("data", (data) => (stdout += data))
        child.stderr.on("data", (data) => (stderr += data))
        child.on("error", no)
        child.on("close", (code) => yes({ code, stdout, stderr }))
    })
}

const BUN = process.env.ICM_HOST_BUN

test(
    "cli transport LIVE: with HTTP_PROXY set, the CLI reaches the stub directly and the proxy receives nothing",
    { skip: BUN ? false : "ICM_HOST_BUN is not set" },
    async () => {
        const stub = await listen(() => [200, JSON.stringify({ success: true, message: "stub-reached" })])
        const proxy = await listen(() => [502, JSON.stringify({ success: false, message: "proxied" })])
        try {
            const base: NodeJS.ProcessEnv = { ...process.env }
            for (const name of Object.keys(base)) {
                if (/^(https?_proxy|all_proxy|no_proxy)$/i.test(name)) delete base[name]
            }
            const proxied: NodeJS.ProcessEnv = {
                ...base,
                HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
                http_proxy: `http://127.0.0.1:${proxy.port}`,
            }
            const stubUrl = `http://127.0.0.1:${stub.port}`

            // CONTROL: the shipped request shape before this change, a plain fetch on this Bun, goes
            // to the fake proxy, so a zero below is the fix rather than a proxy that never listens.
            const control = await run(
                BUN!,
                ["-e", `fetch(${JSON.stringify(`${stubUrl}/command`)}, { method: "POST", headers: { Authorization: "Bearer ${TOKEN}" }, body: "{}" }).catch(() => {})`],
                proxied,
            )
            assert.equal(control.code, 0, control.stderr)
            assert.equal(proxy.requests.length, 1, "control: the fake proxy receives a plain fetch")
            assert.equal(proxy.requests[0].authorization, `Bearer ${TOKEN}`)
            assert.equal(stub.requests.length, 0)
            proxy.requests.length = 0

            const cliEnv: NodeJS.ProcessEnv = {
                ...proxied,
                ICM_IPC_URL: stubUrl,
                ICM_IPC_TOKEN: TOKEN,
                ICM_SESSION_ID: "ses_cli_transport",
                OPENCODE_SESSION_ID: "ses_cli_transport",
            }
            const cli = await run(BUN!, [join(ROOT, "lib", "cli.ts"), "context-status"], cliEnv)
            assert.equal(cli.code, 0, cli.stderr)
            assert.match(cli.stdout, /stub-reached/)
            assert.equal(proxy.requests.length, 0, "the proxy receives nothing")
            assert.equal(stub.requests.length, 1)
            assert.equal(stub.requests[0].line, "POST /command")
            assert.equal(stub.requests[0].authorization, `Bearer ${TOKEN}`)

            // Another address is refused before the token is attached: nothing reaches either listener.
            const refused = await run(
                BUN!,
                [join(ROOT, "lib", "cli.ts"), "context-status"],
                { ...cliEnv, ICM_IPC_URL: `http://localhost:${stub.port}` },
            )
            assert.equal(refused.code, 1)
            assert.match(refused.stderr, /ICM CLI unavailable in this session/)
            assert.equal(proxy.requests.length, 0)
            assert.equal(stub.requests.length, 1)
        } finally {
            stub.server.close()
            proxy.server.close()
        }
    },
)
