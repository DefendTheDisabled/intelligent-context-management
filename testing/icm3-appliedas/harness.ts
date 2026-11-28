// Author: Associate-Opus (ses_e06e963ecffe95injinxJX8EAL) 2026-11-20T07:27-06:00
// CP-ctx-088 native gates: the run library. One run = one private directory under the icm3-appliedas run root with its own
// home, XDG roots, config, DB and captures; a loopback fake provider; and `opencode serve` generations of the pinned Core
// (4b0419e201) loading one ICM packet directly as its plugin entry (INSTALL section 1). Credential-free and model-free.
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { wireOf, type Protocol } from "./wire.ts"

export const ROOT = "C:\\ai-work\\testing\\_test-runs\\icm3-appliedas"
// FX_CORE selects another extracted Core in the run root (core-<commit8>, made by prepare/extract-core.mjs and
// prepare-deps.ps1); the default is the Core the first gates ran on.
export const CORE_COMMIT = process.env.FX_CORE ?? "4b0419e20180f708193f01b77ee6dd73eb69427b"
if (!/^[a-f0-9]{40}$/.test(CORE_COMMIT)) throw new Error("FX_CORE must be a full 40-hex Core commit")
export const CORE_DIR = path.join(ROOT, `core-${CORE_COMMIT.slice(0, 8)}`)
// The candidate is parameterized: FX_CANDIDATE=<40-hex ICM commit> selects packet-<i8> in the run root (built and sealed by
// prepare/build-candidate.ps1). The default is the first qualified tip. A packet whose receipt names another commit is refused.
const CANDIDATE = process.env.FX_CANDIDATE ?? "4a96cf9a3714143f9fb01f0cfbb559044214ba5a"
assert.match(CANDIDATE, /^[a-f0-9]{40}$/, "FX_CANDIDATE must be a full 40-hex ICM commit")
// Fault variants (M1 native probe): a sealed packet copied without the DeepSeek V4 Pro counter vocabulary, so the chat
// route's counter (deepseekV4ProCompact) cannot load: a counter outage. Test-only; made on demand from the sealed base.
export const FAULT_ASSET = "assets/deepseek-v4-pro/deepseek-v4-pro.bpec.zst"
const CP083 = "41ff6da0c7b50071f42420aefb98c9d77501abb2"
export const PACKETS = {
    candidate: { dir: path.join(ROOT, `packet-${CANDIDATE.slice(0, 8)}`), commit: CANDIDATE, base: undefined as string | undefined },
    cp083: { dir: path.join(ROOT, "packet-41ff6da0"), commit: CP083, base: undefined as string | undefined },
    candidateNoCounter: { dir: path.join(ROOT, `packet-${CANDIDATE.slice(0, 8)}-nodeepseek`), commit: CANDIDATE, base: path.join(ROOT, `packet-${CANDIDATE.slice(0, 8)}`) },
    cp083NoCounter: { dir: path.join(ROOT, "packet-41ff6da0-nodeepseek"), commit: CP083, base: path.join(ROOT, "packet-41ff6da0") },
}
/** The packet's receipt binds its commit; a fault variant is its sealed base minus FAULT_ASSET only (made if absent). */
export function verifyPacket(name: PacketName) {
    const p = PACKETS[name], sealed = p.base ?? p.dir
    const receipt = JSON.parse(readFileSync(`${sealed}-receipt.json`, "utf8"))
    assert.equal(receipt.icm_commit, p.commit, `${name} packet receipt names ${receipt.icm_commit}, not ${p.commit}`)
    if (p.base) {
        if (!existsSync(p.dir)) {
            cpSync(p.base, p.dir, { recursive: true, filter: (src) => path.relative(p.base!, src).replaceAll("\\", "/") !== FAULT_ASSET })
            writeFileSync(`${p.dir}-fault.json`, JSON.stringify({ schema: "icm3-appliedas-fault-packet-v1", base: p.base, commit: p.commit, removed: FAULT_ASSET,
                purpose: "CP-ctx-088 M1 native probe: counter outage; test-only, never deployable, seal deliberately broken", at: new Date().toISOString() }, null, 2))
        }
        assert(existsSync(path.join(p.base, FAULT_ASSET)) && !existsSync(path.join(p.dir, FAULT_ASSET)), `${name}: the fault asset must exist in the base and be absent from the variant`)
        assert.equal(readFileSync(path.join(p.dir, "server.js")).equals(readFileSync(path.join(p.base, "server.js"))), true, `${name}: server.js differs from its base`)
    }
    assert(existsSync(path.join(p.dir, "server.js")), `${name} packet missing at ${p.dir}`)
}
verifyPacket("candidate"); verifyPacket("cp083")
export type PacketName = keyof typeof PACKETS
const BUN = "C:\\ai-work\\testing\\runtime\\bun-1.4.2\\bun.exe"
const HERE = import.meta.dir
export const FIXTURE_KEY = "fx-fixture-key-not-a-credential"
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
export const sha = (value: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(value).digest("hex")

export type Route = { key: string; protocol: Protocol; model: { providerID: string; id: string } }
export const ROUTES: Record<string, Route> = {
    chat: { key: "chat", protocol: "openai-chat", model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" } },
    anthropic: { key: "anthropic", protocol: "anthropic-messages", model: { providerID: "anthropic", id: "claude-opus-5-5" } },
    responses: { key: "responses", protocol: "openai-responses", model: { providerID: "openai", id: "gpt-6.2-sol" } },
    gemini: { key: "gemini", protocol: "gemini", model: { providerID: "google", id: "gemini-3.8-pro" } },
}
export type Plan = { text?: string; tool?: string; args?: Record<string, unknown>; promptTokens?: number }

type Child = { name: string; proc: ReturnType<typeof Bun.spawn>; pid: number; out: string; err: string }

export class Run {
    readonly dir: string; readonly captures: string; readonly project: string; readonly dbFile: string
    readonly run = randomBytes(16).toString("hex"); readonly password = randomBytes(18).toString("base64url")
    provider?: Child & { origin: string }
    core?: Child & { origin: string; generation: string; packet: PacketName }
    readonly generations: any[] = []
    readonly log: any[] = []
    constructor(readonly label: string, opts: { fresh?: boolean } = {}) {
        assert.match(label, /^[a-z0-9][a-z0-9-]{1,60}$/)
        this.dir = path.join(ROOT, "runs", label)
        if (opts.fresh !== false) assert(!existsSync(this.dir), `run ${label} exists; choose a new label`)
        for (const d of ["captures", "project", "home", "appdata", "local", "programdata", "config\\opencode", "data", "state", "cache", "tmp", "launch"])
            mkdirSync(path.join(this.dir, d), { recursive: true })
        this.captures = path.join(this.dir, "captures"); this.project = path.join(this.dir, "project"); this.dbFile = path.join(this.dir, "opencode.db")
        writeFileSync(path.join(this.dir, "run-owner.json"), JSON.stringify({ owner: "Associate-Opus ses_e06e963ecffe95injinxJX8EAL", builder: "ses_e0d0e1e03ffeo6yIYV64g0SqjH",
            purpose: "CP-ctx-088 native gates; synthetic fixture data only, no credentials", label, run: this.run, at: new Date().toISOString() }, null, 2))
    }
    note(value: Record<string, unknown>) { const row = { at: new Date().toISOString(), ...value }; this.log.push(row); appendFileSync(path.join(this.dir, "harness.jsonl"), JSON.stringify(row) + "\n") }
    private corePreload() { return realpathSync(Bun.resolveSync("@opentui/solid/preload", path.join(CORE_DIR, "packages", "cli"))) }
    env(role: "provider" | "core"): Record<string, string> {
        const d = this.dir
        const preload = [`--preload=${path.join(HERE, "network-guard.ts")}`, ...(role === "core" ? [`--preload=${this.corePreload()}`] : [])]
        for (const p of preload) assert(!/\s/.test(p), "preload paths must be whitespace-free")
        return {
            SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows", COMSPEC: "C:\\Windows\\System32\\cmd.exe", PATHEXT: ".COM;.EXE;.BAT;.CMD",
            PATH: "C:\\ai-work\\testing\\runtime\\bun-1.4.2;C:\\ai-work\\testing\\runtime\\ripgrep-15.1.0;C:\\Program Files\\Git\\cmd;C:\\Program Files\\Git\\bin;C:\\Program Files\\Git\\usr\\bin;C:\\Program Files\\PowerShell\\7;C:\\Program Files\\nodejs;C:\\Windows\\System32;C:\\Windows",
            HOME: `${d}\\home`, USERPROFILE: `${d}\\home`, APPDATA: `${d}\\appdata`, LOCALAPPDATA: `${d}\\local`, ProgramData: `${d}\\programdata`, HOMEDRIVE: "C:", HOMEPATH: `${d}\\home`.slice(2),
            XDG_CONFIG_HOME: `${d}\\config`, XDG_DATA_HOME: `${d}\\data`, XDG_STATE_HOME: `${d}\\state`, XDG_CACHE_HOME: `${d}\\cache`,
            OPENCODE_CONFIG_DIR: `${d}\\config\\opencode`, OPENCODE_DB: this.dbFile, TEMP: `${d}\\tmp`, TMP: `${d}\\tmp`, TMPDIR: `${d}\\tmp`,
            BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", BUN_INSTALL_CACHE_DIR: `${d}\\bun-cache`, BUN_INSTALL: `${d}\\bun-home`,
            OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1",
            OPENCODE_DISABLE_EXTERNAL_SKILLS: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1", OPENCODE_DISABLE_FILEWATCHER: "1", OPENCODE_DISABLE_FFF: "1",
            OPENCODE_PASSWORD: this.password, OPENCODE_SERVER_PASSWORD: this.password,
            POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off", TERM: "xterm-256color",
            HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1",
            FX_GUARD_LOG: path.join(this.captures, "network-guard.jsonl"), FX_ROLE: role,
            BUN_OPTIONS: `--no-env-file --no-install --conditions=browser ${preload.join(" ")}`,
        }
    }
    private spawn(name: string, args: string[], role: "provider" | "core"): Child {
        const proc = Bun.spawn([BUN, ...args], { cwd: this.project, env: this.env(role), stdin: "pipe", stdout: "pipe", stderr: "pipe" })
        const child: Child = { name, proc, pid: proc.pid, out: path.join(this.dir, "launch", `${name}.stdout.log`), err: path.join(this.dir, "launch", `${name}.stderr.log`) }
        void (async () => { for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) appendFileSync(child.err, chunk) })()
        return child
    }
    private async ready(child: Child, pattern: RegExp, ms = 180000): Promise<string> {
        const reader = (child.proc.stdout as ReadableStream<Uint8Array>).getReader(), decoder = new TextDecoder()
        let buffer = ""; const end = Date.now() + ms
        while (Date.now() < end) {
            const part = await Promise.race([reader.read(), sleep(end - Date.now()).then(() => undefined)])
            if (!part) break
            if (part.done) throw new Error(`${child.name} exited before readiness; see ${child.err}`)
            const text = decoder.decode(part.value, { stream: true }); appendFileSync(child.out, text); buffer += text
            const match = pattern.exec(buffer)
            if (match) {
                void (async () => { for (;;) { const p = await reader.read(); if (p.done) break; appendFileSync(child.out, p.value) } })()
                return match[1]!
            }
        }
        throw new Error(`${child.name}: no readiness in ${ms} ms`)
    }
    async startProvider() {
        const input = path.join(this.dir, "launch", "provider-input.json")
        writeFileSync(input, JSON.stringify({ captures: this.captures, run: this.run }))
        const child = this.spawn("provider", [path.join(HERE, "fake-provider.ts"), input], "provider")
        const line = await this.ready(child, /FX_PROVIDER_READY (\{.*\})/)
        const info = JSON.parse(line)
        assert.equal(info.run, this.run)
        this.provider = { ...child, origin: info.origin }
        this.note({ event: "provider-ready", origin: info.origin, pid: child.pid })
    }
    writeConfig(packet: PacketName, placeholders: boolean) {
        assert(this.provider)
        const o = this.provider.origin
        const model = (id: string, name: string) => ({ modelID: id, name, limit: { context: 1000000, input: 1000000, output: 1024 },
            capabilities: { tools: true, input: ["text"], output: ["text"] }, settings: { notices: { requestOnly: "refuse" } } })
        const rules = [{ action: "*", resource: "*", effect: "deny" }, ...["read", "shell", "extract-distill", "compress", "prune", "execute-management"].map((action) => ({ action, resource: "*", effect: "allow" }))]
        const document = {
            plugins: ["-opencode.provider.lmstudio", "-opencode.provider.ollama", "-opencode.provider.vllm", { package: PACKETS[packet].dir }],
            snapshots: false, warming: false, share: "disabled", update: "disable", shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
            model: "opencode-go/deepseek-v4.1-flash", default_agent: "fx", permissions: rules,
            agents: { fx: { mode: "primary", description: "CP-ctx-088 scripted fixture", system: "Credential-free fixture. The loopback provider scripts mechanical actions; not model judgment.", model: "opencode-go/deepseek-v4.1-flash" },
                title: { disabled: true }, compaction: { model: "opencode-go/deepseek-v4.1-flash" } },
            compaction: { buffer: 20000 }, tool_output: { max_bytes: 262144, max_lines: 4000 },
            providers: {
                "opencode-go": { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: `${o}/v1`, encoding: "none", apiKey: FIXTURE_KEY },
                    models: { "deepseek-v4.1-flash": model("deepseek-v4.1-flash", "FX DeepSeek V4.1 Flash (fixture route)"),
                        // A small window for the near-limit floor fixture (G4 floor); the fake's budget mode refuses past it.
                        "deepseek-small": { ...model("deepseek-small", "FX small-window chat (floor fixture)"), limit: { context: 40000, input: 40000, output: 1024 } } } },
                anthropic: { package: "@opencode/ai/providers/anthropic", settings: { baseURL: `${o}/v1`, apiKey: FIXTURE_KEY },
                    models: { "claude-opus-5-5": model("claude-opus-5-5", "FX Claude Opus 5.5 (fixture route)") } },
                openai: { package: "@opencode/ai/providers/openai", settings: { baseURL: `${o}/v1`, apiKey: FIXTURE_KEY, encoding: "none", transport: "websocket" },
                    models: { "gpt-6.2-sol": model("gpt-6.2-sol", "FX GPT-6.2 Sol (fixture route)") } },
                google: { package: "@opencode/ai/providers/google", settings: { baseURL: `${o}/v1beta`, apiKey: FIXTURE_KEY },
                    models: { "gemini-3.8-pro": model("gemini-3.8-pro", "FX Gemini 3.8 Pro (fixture route)") } },
            },
        }
        writeFileSync(path.join(this.dir, "config", "opencode", "opencode.json"), JSON.stringify(document, null, 2))
        this.writeIcmConfig(placeholders)
    }
    writeIcmConfig(placeholders: boolean) {
        const icm = { enabled: true, debug: true, snapshots: "all", protectedUserMessages: true, protectedCompressedBlocks: false, protectedDistilledOutputs: false, protectedFilePatterns: [],
            commands: { protectedTools: [] },
            tools: { settings: { protectedTools: [], appliedCallPlaceholders: placeholders }, compress: { permission: "allow", protectedTools: [] }, prune: { permission: "allow" }, distill: { permission: "allow" } },
            contextAwareness: { mode: "optimize", stepProtection: 0, thresholds: { managementPhase: 99, critical: 100 }, accumulationInterval: { optimize: 4096, cyclic: 0, compact: 0 },
                overflowProtection: { enabled: true, safetyMargin: 4000, operationalRoom: 8000, maxWithheldOutputs: 16, reachBackstopPct: 1, excludedTools: ["shell"] } } }
        writeFileSync(path.join(this.dir, "config", "opencode", "icm.jsonc"), JSON.stringify(icm, null, 2))
        this.note({ event: "icm-config-published", appliedCallPlaceholders: placeholders, sha256: sha(readFileSync(path.join(this.dir, "config", "opencode", "icm.jsonc"))) })
    }
    async startCore(generation: string, packet: PacketName, placeholders = true) {
        assert(!this.core, "a Core generation is already running")
        verifyPacket(packet)
        this.writeConfig(packet, placeholders)
        const child = this.spawn(`core-${generation}`, ["--no-env-file", path.join(CORE_DIR, "packages", "cli", "src", "index.ts"), "serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"], "core")
        const origin = await this.ready(child, /server listening on (http:\/\/127\.0\.0\.1:[0-9]+)/)
        this.core = { ...child, origin, generation, packet }
        const info = await this.api("GET", "/api/info")
        assert.equal(info.pid, child.pid, "serving PID is the spawned Core")
        this.generations.push({ generation, packet, packetCommit: PACKETS[packet].commit, placeholders, pid: child.pid, origin, at: new Date().toISOString() })
        this.note({ event: "core-ready", generation, packet, placeholders, pid: child.pid })
    }
    async stopCore() {
        if (!this.core) return
        const pid = this.core.pid
        Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" })
        await this.core.proc.exited
        this.note({ event: "core-stopped", generation: this.core.generation, pid, exit: this.core.proc.exitCode })
        this.core = undefined
    }
    async stopProvider() {
        if (!this.provider) return
        try { (this.provider.proc.stdin as any).end() } catch {}
        const done = await Promise.race([this.provider.proc.exited.then(() => true), sleep(5000).then(() => false)])
        if (!done) Bun.spawnSync(["taskkill", "/PID", String(this.provider.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" })
        await this.provider.proc.exited
        this.note({ event: "provider-stopped", pid: this.provider.pid, graceful: done })
        this.provider = undefined
    }
    async shutdown() { await this.stopCore(); await this.stopProvider() }

    // ---- Core HTTP API ---------------------------------------------------------------------------------------------
    async api(method: string, route: string, value?: unknown, okStatus = [200, 201, 204]) {
        assert(this.core, "no Core running")
        const response = await fetch(this.core.origin + route, { method, redirect: "error", signal: AbortSignal.timeout(300000),
            headers: { authorization: "Basic " + Buffer.from(`opencode:${this.password}`).toString("base64"), ...(value === undefined ? {} : { "content-type": "application/json" }) },
            body: value === undefined ? undefined : JSON.stringify(value) })
        const text = await response.text()
        appendFileSync(path.join(this.dir, "api.jsonl"), JSON.stringify({ at: Date.now(), method, route, status: response.status, bytes: text.length }) + "\n")
        assert(okStatus.includes(response.status), `${method} ${route}: ${response.status} ${text.slice(0, 1500)}`)
        return text ? JSON.parse(text) : undefined
    }
    async fx(method: string, route: string, value?: unknown) {
        assert(this.provider)
        const response = await fetch(this.provider.origin + "/__fx/" + route, { method, headers: { "x-fx-run": this.run, ...(value === undefined ? {} : { "content-type": "application/json" }) },
            body: value === undefined ? undefined : JSON.stringify(value) })
        assert.equal(response.status, 200, `fixture ${route}: ${response.status}`)
        return response.json() as Promise<any>
    }
    async state() { return this.fx("GET", "state") }
    async create(route: Route, title = "fx") {
        const made = (await this.api("POST", "/api/session", { title: `${title} ${route.key}`, agent: "fx", model: route.model, location: { directory: this.project } })).data
        assert.equal(typeof made.id, "string")
        this.note({ event: "session", id: made.id, route: route.key, title })
        return made.id as string
    }
    async switchModel(sid: string, route: Route) { await this.api("POST", `/api/session/${sid}/model`, { model: route.model }); this.note({ event: "switch-model", sid, route: route.key }) }
    /** One user turn: queue the plans, prompt, wait for the session to settle, and return the provider entries it caused. */
    async turn(sid: string, text: string, plans: Plan[]) {
        const before = (await this.state()).serial as number
        await this.fx("POST", "plan", { plans, replace: true })
        await this.api("POST", `/api/session/${sid}/prompt`, { text })
        await this.idle(sid)
        const state = await this.state()
        const entries = (state.entries as any[]).filter((e) => e.n > before)
        this.note({ event: "turn", sid, text: text.slice(0, 60), requests: entries.map((e) => e.n), leftoverPlans: state.queued })
        return { entries, leftover: state.queued as number }
    }
    async idle(sid: string) { await this.api("POST", `/api/experimental/session/${sid}/wait`) }
    async messages(sid: string) { return (await this.api("GET", `/api/session/${sid}/message?order=asc&limit=200`)).data as any[] }
    body(entry: any): any {
        const file = path.join(this.captures, entry.filename)
        if (entry.transport === "websocket") return { ...JSON.parse(readFileSync(file, "utf8")), input: JSON.parse(readFileSync(file.replace(/\.json$/, ".full-input.json"), "utf8")) }
        return JSON.parse(readFileSync(file, "utf8"))
    }
    rawFrame(entry: any): any { return JSON.parse(readFileSync(path.join(this.captures, entry.filename), "utf8")) }
    wire(entry: any) { return wireOf(entry.protocol, this.body(entry)) }

    // ---- DB (read-only) ---------------------------------------------------------------------------------------------
    db<T>(fn: (db: Database) => T): T {
        const db = new Database(this.dbFile, { readonly: true })
        try { db.exec("PRAGMA query_only=ON"); return fn(db) } finally { db.close() }
    }
    records(sid: string) {
        return this.db((db) => (db.query("SELECT * FROM _acf_context_record WHERE session_id = ? ORDER BY commit_rev, ordinal").all(sid) as any[]).map((r) =>
            Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" && /^[[{]/.test(v) ? (() => { try { return JSON.parse(v) } catch { return v } })() : v]))))
    }
    /** Stored tool parts: Core 4b04 keeps them in the assistant row's `content` (session_message.data), not session_part. */
    toolParts(sid: string) {
        return this.db((db) => (db.query("SELECT id, seq, data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq").all(sid) as any[])
            .flatMap((r) => { const data = JSON.parse(r.data); return (data.content ?? []).filter((c: any) => c?.type === "tool").map((c: any) => ({ messageId: r.id, seq: r.seq, ...c })) }))
    }
    tool(sid: string, callId: string) { return this.toolParts(sid).find((p) => p.id === callId) }
    /** ICM's records, split into applied-call presentation records and everything else (products, carriers, omissions). */
    icmRecords(sid: string) {
        const rows = this.db((db) => db.query("SELECT id, kind, body, supersedes, retired_rev, retired_reason, commit_rev, meta FROM _acf_context_record WHERE session_id = ? ORDER BY commit_rev, ordinal").all(sid) as any[])
            .map((r) => { const meta = JSON.parse(r.meta ?? "null")?.value ?? null, body = JSON.parse(r.body ?? "null")?.record ?? null
                return { id: r.id as string, kind: r.kind as string, meta, record: body, supersedes: JSON.parse(r.supersedes ?? "[]") as string[], retired: r.retired_rev as number | null, retiredReason: r.retired_reason, rev: r.commit_rev as number } })
        return { applied: rows.filter((r) => r.meta?.kind === "applied-call"), other: rows.filter((r) => r.meta?.kind !== "applied-call") }
    }
    lastAssistantError(sid: string) {
        const row = this.db((db) => db.query("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq DESC LIMIT 1").get(sid) as any)
        return row ? JSON.parse(row.data).error : undefined
    }
    commits(sid: string) { return this.db((db) => db.query("SELECT COUNT(*) AS n FROM _acf_context_commit WHERE session_id = ?").get(sid) as any).n as number }
    copyDb(to: string) {
        for (const suffix of ["", "-wal", "-shm"]) if (existsSync(this.dbFile + suffix)) copyFileSync(this.dbFile + suffix, to + suffix)
    }
    icmLogLines(pattern: RegExp) {
        // CP-ctx-100: the new root under the data folder; runs before it kept logs under config.
        const out: string[] = []
        if (!existsSync(root)) return out
        const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (f.endsWith(".log")) for (const l of readFileSync(f, "utf8").split(/\r?\n/)) if (pattern.test(l)) out.push(l) } }
        walk(root); return out
    }
}

/** Write deterministic synthetic data files into the project for read tool calls. */
export function dataFile(run: Run, file: string, lines = 80) {
    const data = Array.from({ length: lines }, (_, i) => `${String(i).padStart(4, "0")} ${sha(`${run.run}/${file}/${i}`).repeat(2)}`).join("\n") + "\n"
    writeFileSync(path.join(run.project, file), data)
    return path.join(run.project, file)
}
/** The single `<icm-id>msgNNNN</icm-id>` label in the result of call `callId` as the protocol carries it. */
export function labelOf(run: Run, entry: any, callId: string) {
    const results = run.wire(entry).results.filter((r) => r.callId === callId)
    assert.equal(results.length, 1, `one result for ${callId}`)
    const labels = [...results[0]!.text.matchAll(/<icm-id>(msg\d+)<\/icm-id>/g)].map((m) => m[1]!)
    assert.equal(labels.length, 1, `one label in ${callId}'s result: ${results[0]!.text.slice(0, 200)}`)
    return labels[0]!
}
/** The fake's call ID for request n, per protocol. */
export const callIdFor = (protocol: Protocol, n: number) => protocol === "anthropic-messages" ? `toolu_fx_${n}` : `call_fx_${n}`
/** Process census: any live process whose command line names this run root. */
export function census(): { pid: number; name: string; cmd: string }[] {
    const out = Bun.spawnSync(["pwsh", "-NoProfile", "-Command",
        "Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -like '*_test-runs\icm3-appliedas\runs\*' -or $_.CommandLine -like '*core-" + CORE_COMMIT.slice(0, 8) + "*') -and $_.ProcessId -ne $PID } | ForEach-Object { '{0}|{1}|{2}' -f $_.ProcessId,$_.Name,$_.CommandLine }"],
        { stdout: "pipe" }).stdout.toString().trim()
    return (out ? out.split(/\r?\n/).map((l) => { const [pid, name, ...cmd] = l.split("|"); return { pid: Number(pid), name: name!, cmd: cmd.join("|") } }) : []).filter((p) => p.pid !== process.pid && p.pid !== process.ppid)
}
