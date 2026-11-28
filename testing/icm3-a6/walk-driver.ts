// Author: Associate-GPT 2026-11-01T12:52-06:00
// Edited by: Partner-GPT 2026-11-02T04:25-06:00 — R84 PR05 compares restart history/system bytes and excludes request-only content; Native remains unrun.
// Native HTTP/SSE + deferred provider control adapted from cp083/integrate.
// No product imports, private handlers, fabricated refs/IPC coordinates or model
// polling. These are explicit mechanical fixtures, not agent-judgment tests.
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"

type Input = { root: string; container: string; run: string; server: string; provider: string; project: string; database: string;
    password: string; phase: "before-restart" | "after-restart"; corePid: number; coreBirth: string; coreCommit: string; candidate: string; generation: string }
type Entry = { n: number; at: number; bytes: number; arm: { id: string; story: string; model: string; mode: "ordinary" | "compact" }; filename: string; sha256: string; tools: string[] }
type Held = { entry: Entry; body: any; sid: string; story: string; model: string }
type Plan = { text?: string; tool?: string; args?: Record<string, unknown>; promptTokens?: number; httpError?: 429 | "context-length" }
const input = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as Input
assert.equal(input.root, process.env.A6_ROOT); assert.equal(input.run, process.env.A6_RUN)
assert.equal(input.container, process.env.A6_CONTAINER_ROOT)
assert.match(input.coreCommit, /^b610758420[a-f0-9]{30}$/)
assert.equal(input.database, path.join(input.root, "a6-private.db"))
assert.equal(input.database, process.env.OPENCODE_DB)
assert.equal(input.server, process.env.A6_CORE_ORIGIN); assert.equal(input.provider, process.env.A6_PROVIDER_ORIGIN)
const captures = path.join(input.root, "captures"), marker = (story: string) => `A6:${input.run}:${story}`
const promptFor = (story: string) => marker(story) + " Controlled native fixture; act only through the advertised tools."
const auth = { authorization: "Basic " + Buffer.from(`opencode:${input.password}`).toString("base64") }
const admin = { "x-a6-run": input.run }
const stateFile = path.join(captures, "walk-state.json")
const gates: any[] = [], owed: any[] = [], observations: any[] = [], sessions = new Set<string>()
const requiredOutstanding: { id: string; status: "NOT_ESTABLISHED" | "FAIL"; reason: string; detail?: unknown }[] = []
const clauseVerdicts: any[] = []
let r77Probe: { sid: string; targets: any[]; loads: any[]; started: number } | undefined
function required(id: string, status: "NOT_ESTABLISHED" | "FAIL", reason: string, detail?: unknown) {
    requiredOutstanding.push({ id, status, reason, detail })
}
function verdictOf(functional: boolean, outstanding: typeof requiredOutstanding) {
    const complete = functional && outstanding.length === 0
    return { functional, complete, pass: complete, verdict: !functional || outstanding.some((r) => r.status === "FAIL") ? "FAIL" : complete ? "PASS" : "INCOMPLETE" }
}
let cursor = 0, armSerial = 0, sseFailure: unknown, eventAbort: AbortController | undefined
const events: any[] = [], eventWaiters = new Set<() => void>()
const flat = (value: any): string => typeof value === "string" ? value : Array.isArray(value) ? value.map((v) => typeof v === "string" ? v : v?.text ?? "").join("\n") : ""
const content = (body: any) => (body.messages ?? []).filter((m: any) => m.role !== "system").map((m: any) => flat(m.content)).join("\n")
const sha = (value: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(value).digest("hex")
const dump = (name: string, value: unknown) => writeFileSync(path.join(captures, name), JSON.stringify(value, null, 2) + "\n")
function gate(id: string, okay: unknown, detail: unknown = {}) {
    const row = { id, ok: Boolean(okay), detail }; gates.push(row); console.log(JSON.stringify({ gate: row }))
    assert(okay, `${id}: ${JSON.stringify(detail)}`)
}
function witness<T>(items: T[], positive: (item: T) => boolean, confusable: T, label: string): T {
    const found = items.filter(positive)
    gate(label + ".selection", found.length === 1 && !positive(confusable), { witnesses: found.length, confusableRejected: !positive(confusable) })
    return found[0]
}
async function http(base: string, headers: Record<string, string>, method: string, route: string, value?: unknown) {
    const response = await fetch(base + route, { method, headers: { ...headers, ...(value === undefined ? {} : { "content-type": "application/json" }) },
        body: value === undefined ? undefined : JSON.stringify(value), redirect: "error", signal: AbortSignal.timeout(120000) })
    const text = await response.text()
    appendFileSync(path.join(captures, `http-${input.phase}.jsonl`), JSON.stringify({ at: Date.now(), method, route, status: response.status, bytes: text.length }) + "\n")
    assert([200, 201, 204].includes(response.status), `${method} ${route}: ${response.status} ${text.slice(0, 1200)}`)
    return text ? JSON.parse(text) : undefined
}
const api = (method: string, route: string, value?: unknown) => http(input.server, auth, method, route, value)
const fixture = (method: string, route: string, value?: unknown) => http(input.provider, admin, method, "/__a6/" + route, value)
const idle = (sid: string) => api("POST", `/api/experimental/session/${sid}/wait`)
const status = async (sid: string) => (await api("GET", `/api/experimental/session/${sid}/context/status`)).data

async function startEvents() {
    eventAbort = new AbortController()
    const response = await fetch(input.server + "/api/event", { headers: auth, signal: eventAbort.signal, redirect: "error" })
    assert.equal(response.status, 200)
    const reader = response.body!.getReader(), decoder = new TextDecoder()
    void (async () => {
        let buffer = ""
        for (;;) {
            const part = await reader.read(); if (part.done) break
            buffer += decoder.decode(part.value, { stream: true }).replace(/\r\n/g, "\n")
            for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
                const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2)
                const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n")
                if (!data) continue
                const raw = JSON.parse(data), row = { seq: events.length, at: Date.now(), type: raw.type, data: raw.data ?? {}, raw }
                events.push(row); appendFileSync(path.join(captures, `events-${input.phase}.jsonl`), JSON.stringify(row) + "\n")
                for (const notify of eventWaiters) notify()
            }
        }
    })().catch((error) => { if (!eventAbort?.signal.aborted) { sseFailure = String(error); for (const notify of eventWaiters) notify() } })
    await event((row) => row.type === "server.connected", "server.connected")
}
function event(predicate: (value: any) => boolean, label: string): Promise<any> {
    return new Promise((resolve, reject) => {
        const clean = () => { clearTimeout(timer); eventWaiters.delete(check) }
        const check = () => { const found = events.find(predicate); if (sseFailure) { clean(); reject(sseFailure) } else if (found) { clean(); resolve(found) } }
        const timer = setTimeout(() => { clean(); reject(new Error("SSE deadline: " + label)) }, 90000)
        eventWaiters.add(check); check()
    })
}
async function pages(sid: string) {
    const rows: any[] = [], cursors = new Set<string>()
    let route = `/api/session/${sid}/message?order=asc&limit=200`
    for (;;) {
        const page = await api("GET", route)
        assert(Array.isArray(page.data) && page.data.length <= 200)
        rows.push(...page.data); assert(rows.length <= 2000, "A6 is session-bounded, not an unbounded transcript census")
        const next = page.cursor?.next
        if (!next) return rows
        assert(!cursors.has(next), "Repeated pagination cursor"); cursors.add(next)
        route = `/api/session/${sid}/message?limit=200&cursor=${encodeURIComponent(next)}`
    }
}
function db(sid: string, name?: string) {
    assert(sessions.has(sid), "SQL session was not created/adopted by this run")
    assert(existsSync(input.database))
    const connection = new Database(input.database, { readonly: true, strict: true })
    try {
        connection.exec("PRAGMA query_only=ON")
        const bounded = (table: string, order: string) => {
            const rows = connection.query(`SELECT * FROM ${table} WHERE session_id = ? ORDER BY ${order} LIMIT 2001`).all(sid) as any[]
            assert(rows.length <= 2000, `Oversize private fixture: ${table}`)
            return rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
                ["data", "body", "meta", "state", "template", "delta", "omission", "normalized", "targets", "supersedes"].includes(key) && typeof value === "string" ? JSON.parse(value) : value])))
        }
        const result = { messages: bounded("session_message", "seq"), parts: bounded("session_part", "message_id, ordinal"),
            state: bounded("_acf_context_session", "session_id"), records: bounded("_acf_context_record", "commit_rev, ordinal"),
            commits: bounded("_acf_context_commit", "revision"), labels: bounded("_acf_context_label", "ordinal"),
            readings: bounded("_acf_context_reading", "assistant_message_id") }
        if (name) dump(name + ".db.json", result)
        return result
    } finally { connection.close() }
}
const meta = (r: any) => r.meta?.value ?? r.body?.record?.meta
const activeProducts = (snapshot: ReturnType<typeof db>) => snapshot.records.filter((r) => r.retired_rev === null &&
    ["tool", "exact-compress", "legacy-compress", "region", "block-removal"].includes(meta(r)?.kind))
const calls = (body: any, name: string) => (body.messages ?? []).flatMap((m: any) => m.role === "assistant" ? m.tool_calls ?? [] : [])
    .filter((call: any) => call.function?.name === name)
const argsOf = (call: any) => typeof call.function.arguments === "string" ? JSON.parse(call.function.arguments) : call.function.arguments
function advertised(body: any, name: string, args: Record<string, unknown>) {
    const tools = body.tools ?? []
    const tool = witness(tools, (t: any) => t.function?.name === name, { function: { name: name + "-confusable" } }, "advertised." + name) as any
    const schema = tool.function.parameters
    assert(schema?.properties && schema.type === "object", `Actual advertised JSON schema missing: ${name}`)
    for (const required of schema.required ?? []) assert(Object.hasOwn(args, required), `${name} missing required ${required}`)
    for (const key of Object.keys(args)) assert(Object.hasOwn(schema.properties, key) || schema.additionalProperties === true, `${name}: unadvertised argument ${key}`)
    if (name === "read") { assert(schema.properties.path && !Object.hasOwn(args, "filePath")); assert.equal(typeof args.path, "string") }
    if (name === "shell") { assert(schema.properties.command && schema.properties.workdir); assert.equal(typeof args.command, "string") }
    dump(`schema-${name}.json`, schema)
}
async function arm(story: string, model: string, mode: "ordinary" | "compact" = "ordinary") {
    const id = `${input.phase}-${++armSerial}`
    await fixture("POST", "arm", { id, story, model, mode })
    return id
}
async function next(id: string, sid: string, story: string, model: string): Promise<Held> {
    const entry = await fixture("GET", "next?" + new URLSearchParams({ after: String(cursor), arm: id })) as Entry
    gate("provider.request-selection", entry.n > cursor && entry.arm.id === id && entry.arm.model === model && entry.arm.story === story,
        { n: entry.n, arm: entry.arm })
    cursor = entry.n
    const raw = readFileSync(path.join(captures, entry.filename))
    gate("provider.raw-hash", sha(raw) === entry.sha256, { n: entry.n, sha256: entry.sha256, bytes: raw.length })
    const body = JSON.parse(raw.toString("utf8"))
    return { entry, body, sid, story, model }
}
async function create(agent: string, model = "allow", parentID?: string) {
    const made = (await api("POST", "/api/session", { title: `A6 ${agent} ${model}`, agent,
        model: { providerID: "a6-fake", id: model }, location: { directory: input.project }, ...(parentID ? { parentID } : {}) })).data
    assert.equal(typeof made.id, "string"); sessions.add(made.id)
    return made.id as string
}
async function begin(sid: string, story: string, model = "allow"): Promise<Held> {
    const id = await arm(story, model)
    await api("POST", `/api/session/${sid}/prompt`, { text: promptFor(story) })
    return next(id, sid, story, model)
}
async function send(h: Held, plan: Plan): Promise<Held> {
    if (plan.tool) advertised(h.body, plan.tool, plan.args ?? {})
    const id = await arm(h.story, h.model)
    await fixture("POST", "reply", { n: h.entry.n, plan })
    return next(id, h.sid, h.story, h.model)
}
async function finish(h: Held, text = "A6 fixture turn complete", promptTokens = 10000) {
    const from = events.length
    await fixture("POST", "reply", { n: h.entry.n, plan: { text, promptTokens } })
    await idle(h.sid)
    const ended = await event((e) => e.seq >= from && e.data?.sessionID === h.sid && /^session\.execution\.(succeeded|failed)$/.test(e.type), "this execution terminal event")
    gate("native.idle-event", ended.type === "session.execution.succeeded", { sid: h.sid, event: ended })
}
const shell = (h: Held, command: string, promptTokens = 10000) => send(h, { tool: "shell", args: { command, workdir: input.project }, promptTokens })
function resultFor(h: Held, previous: Held) {
    const callID = `call_a6_${input.run.slice(0, 8)}_${previous.entry.n}`
    const messages = h.body.messages ?? []
    return flat(witness<any>(messages, (m: any) => m.role === "tool" && m.tool_call_id === callID,
        { role: "tool", tool_call_id: callID + "_wrong" }, "native.tool-result").content)
}
async function command(h: Held, text: string, usage = 10000) {
    const before = h, after = await shell(h, text, usage)
    return { held: after, output: resultFor(after, before) }
}
async function read(h: Held, file: string, limit?: number) {
    const before = h, after = await send(h, { tool: "read", args: { path: path.join(input.project, file), ...(limit === undefined ? {} : { limit }) },
        promptTokens: h.model === "floor" ? 20000 : 10000 })
    const output = resultFor(after, before), labels = [...output.matchAll(/<icm-id>(msg\d+)<\/icm-id>/g)].map((m) => m[1])
    gate("native.read-label", labels.length === 1, { file, labels })
    return { held: after, output, label: labels[0], callID: `call_a6_${input.run.slice(0, 8)}_${before.entry.n}` }
}
function enumRef(output: string, label: string) {
    const lines = output.split("\n"), found = lines.filter((line) => new RegExp(`^\\s*${label}-[^\\s;]+\\s`).test(line))
    const line = witness(found, (line) => line.trimStart().startsWith(label + "-"), label + "X-wrong read", "enumerate.actual-ref")
    const ref = /^\s*(msg\d+-[^\s;]+)/.exec(line)![1]
    gate("enumerate.unprotected-step0", !line.includes("protected:"), { line, governingKey: "contextAwareness.stepProtection", configured: 0 })
    return ref
}
const productMarker = (kind: string) => `A6_${kind}_${input.run.slice(0, 8)}`
function dataFile(file: string, sentinel: string, lines: number, width = 96) {
    const data = Array.from({ length: lines }, (_, index) => index === 0 ? sentinel :
        `${index.toString().padStart(4, "0")} ${sha(`${input.run}/${file}/${index}`).repeat(3).slice(0, width)}`).join("\n") + "\n"
    writeFileSync(path.join(input.project, file), data)
    return { file, sentinel, bytes: Buffer.byteLength(data), sha256: sha(data) }
}
function exactPrefix(before: any, after: any): boolean {
    const old = before.messages ?? [], current = after.messages ?? []
    return old.length > 0 && current.length >= old.length && JSON.stringify(old) === JSON.stringify(current.slice(0, old.length))
}
/** R84's existing canonical Native-message byte domain, not whole HTTP-body replay.
 * History/system objects retain every field and string byte. Only the NEW controlled
 * prompt may carry Core's known single message-label footer (labels.ts's template). */
function compareRestartHistory(before: any, after: any, prompt: string) {
    const prior = before?.messages, current = after?.messages
    if (!Array.isArray(prior) || !prior.length || !Array.isArray(current) || !prompt)
        return { established: false, reason: "Missing captured Native message arrays or controlled resume prompt" }
    const text = (message: any) => typeof message.content === "string" ? message.content :
        Array.isArray(message.content) ? message.content.filter((part: any) =>
            part?.type === "text" && typeof part.text === "string").map((part: any) => part.text).join("") : ""
    const candidates = current.flatMap((message: any, index: number) =>
        message.role === "user" && text(message).startsWith(prompt) ? [index] : [])
    if (candidates.length !== 1)
        return { established: false, reason: "No unique controlled resume message", candidates: candidates.length }
    const index = candidates[0], message = current[index], suffix = text(message).slice(prompt.length)
    const textOnly = typeof message.content === "string" || (Array.isArray(message.content) &&
        message.content.every((part: any) => part?.type === "text" && typeof part.text === "string"))
    const historyBefore = Buffer.from(JSON.stringify(prior), "utf8")
    const historyAfter = Buffer.from(JSON.stringify(current.slice(0, index)), "utf8")
    const systems = (body: any, messages: any[]) => Buffer.from(JSON.stringify([
        Object.hasOwn(body, "system"), body.system,
        messages.filter((message) => message.role === "system" || message.role === "developer"),
    ]), "utf8")
    const systemBefore = systems(before, prior), systemAfter = systems(after, current)
    return { established: true, historyEqual: historyBefore.equals(historyAfter), systemEqual: systemBefore.equals(systemAfter),
        noRequestOnly: textOnly && index === current.length - 1 &&
            (suffix === "" || /^\n<icm-id>msg\d{4,}<\/icm-id>$/.test(suffix)),
        historyMessages: { before: prior.length, after: index },
        historyBytes: { before: historyBefore.length, after: historyAfter.length },
        systemBytes: { before: systemBefore.length, after: systemAfter.length } }
}
function prefixGate(before: Held, after: Held, label: string) {
    const bad = structuredClone(after.body)
    bad.messages[0] = { ...bad.messages[0], content: flat(bad.messages[0].content) + "A6_CONFUSABLE_MUTANT" }
    gate(label, exactPrefix(before.body, after.body) && !exactPrefix(before.body, bad), {
        prior: before.entry.n, next: after.entry.n, historicalMessages: before.body.messages.length,
        canonicalBytes: Buffer.byteLength(JSON.stringify(before.body.messages)),
        canonicalSha256: sha(JSON.stringify(before.body.messages)), mutantRejected: !exactPrefix(before.body, bad),
        scope: "canonical native OpenAI-compatible message bytes, not Claude thinking/cache" })
}
function inputItem(snapshot: ReturnType<typeof db>, name: string, label: string) {
    return witness(snapshot.parts, (part) => part.data?.type === "tool" && part.data.name === name,
        { data: { type: "tool", name: name + "X" } }, label)
}
function snapshotIdentity(snapshot: ReturnType<typeof db>) {
    // Parent invariance is measured outside any parent execution. Not a revision-only proxy.
    return sha(JSON.stringify({ messages: snapshot.messages, parts: snapshot.parts, records: snapshot.records,
        state: snapshot.state, commits: snapshot.commits, labels: snapshot.labels }))
}
function assertProducts(h: Held, names: string[], absent: string[], label: string) {
    const text = content(h.body), result = names.every((name) => text.includes(name)) && absent.every((name) => !text.includes(name))
    observations.push({ type: "wire-product-visibility", label, n: h.entry.n, sid: h.sid,
        present: Object.fromEntries(names.map((name) => [name, text.includes(name)])), absent: Object.fromEntries(absent.map((name) => [name, !text.includes(name)])) })
    gate(label, result, { request: h.entry.n, expectedProducts: names, omittedSentinels: absent })
}
async function disabledAndCheckpoint() {
    const positive = await create("a6-opt"), negative = await create("a6-zero"), disabled = await create("a6-disabled", "allow", positive)
    gate("enrollment.before-first-preparation", (await status(positive)).enrolled === false)
    let h = await begin(disabled, "disabled")
    gate("disabled.no-tools-labels-owner", ["compress", "extract-distill", "prune", "execute-management"].every((name) => !h.entry.tools.includes(name)) &&
        !/<icm-id>msg\d+<\/icm-id>/.test(content(h.body)) && (await status(disabled)).enrolled === false)
    await finish(h)
    for (const [sid, story, expected] of [[positive, "checkpoint", true], [negative, "interval-zero", false]] as const) {
        h = await begin(sid, story)
        const checked = await status(sid)
        gate(story + ".active-owner-offering", checked.enrolled === true && checked.released === false && checked.status === "active" && /icm/i.test(checked.owner ?? "") &&
            ["compress", "extract-distill", "prune", "execute-management", "read", "shell"].every((name) => h.entry.tools.includes(name)) && /<icm-id>msg\d+<\/icm-id>/.test(content(h.body)), checked)
        const capturesForStory = [h]
        for (let index = 0; index < 4; index++) {
            const r = await command(h, "icm-cmd context-status", 10000 + (index + 1) * 8192)
            h = r.held; capturesForStory.push(h)
            if (!expected) gate("interval-zero.runtime-distance", r.output.includes("No assessment checkpoint is scheduled"), r.output)
        }
        const seen = capturesForStory.some((c) => /ICM · WORK PHASE[^\n]*ASSESSMENT OPEN|Metacognitive check-in|ASSESSMENT CHECKPOINT/.test(content(c.body)))
        gate(story + ".checkpoint-discriminator", seen === expected, { seen, expected, interval: expected ? 4096 : 0, requests: capturesForStory.map((v) => v.entry.n) })
        await finish(h); dump(story + ".messages.json", await pages(sid))
    }
}
async function deliveryPair() {
    for (const model of ["allow", "refuse"] as const) {
        const sid = await create("a6-zero", model)
        const first = await begin(sid, "delivery-" + model, model)
        const rows = db(sid, "delivery-" + model + "-first").messages
        const stored = rows.filter((r) => r.type === "synthetic" && r.data.metadata?.stored_notice?.producer === "icm")
        const second = (await command(first, "icm-cmd context-status")).held
        if (model === "allow") {
            gate("delivery.allow-tail-not-stored", stored.length === 0 && /ICM · WORK PHASE/.test(content(first.body)))
        } else {
            const notice = witness(stored, (r) => /ICM · WORK PHASE/.test(r.data.text ?? ""), { data: { text: "ICM · WRONG PHASE" } }, "delivery.refuse-stored-row")
            const inSide = (body: any) => (body.messages ?? []).some((m: any) => m.role === "user" && flat(m.content).includes(notice.data.text))
            gate("delivery.refuse-next-call", !inSide(first.body) && inSide(second.body), { storedRow: notice.id, first: first.entry.n, next: second.entry.n,
                firstPolicy: "refuse", mode: "optimize (same as allow)" })
        }
        await finish(second)
    }
}
async function floorPair() {
    const fixtureFile = dataFile("floor.txt", productMarker("FLOOR_RAW"), 800, 120)
    dump("floor-fixture.json", { ...fixtureFile, input: 60000, output: 1024, safetyMargin: 4000, operationalRoom: 8000,
        nativeReadCapBytes: 51200, negative: "same input boundary; smaller read", usage: "controlled fixture, not billing" })
    for (const [name, limit, withheld] of [["below-boundary", 4, false], ["prepare-floor", 1000, true]] as const) {
        const sid = await create("a6-zero", "floor")
        let h = await begin(sid, name, "floor")
        gate(name + ".initial-no-withholding", !db(sid).records.some((r) => meta(r)?.kind === "withholding"))
        const before = h
        // No read() helper here: a successfully withheld result need not have its original trailing label.
        h = await send(h, { tool: "read", args: { path: path.join(input.project, fixtureFile.file), limit }, promptTokens: 20000 })
        const snap = db(sid, name), records = snap.records.filter((r) => r.retired_rev === null && meta(r)?.kind === "withholding")
        const original = snap.parts.find((p) => p.call_id === `call_a6_${input.run.slice(0, 8)}_${before.entry.n}`)
        gate(name + ".raw-retained", original && flat(original.data.state?.content).includes(fixtureFile.sentinel))
        const wire = content(h.body)
        gate(name + ".transport-product-not-phase", withheld ? records.length > 0 && records.every((r) => r.body.record.recoverable === true &&
            snap.commits.some((c) => c.revision === r.commit_rev && c.author_kind === "preparation")) && !wire.includes(fixtureFile.sentinel) : records.length === 0 && wire.includes(fixtureFile.sentinel),
        { withholdExpected: withheld, requests: [before.entry.n, h.entry.n], records: records.map((r) => ({ id: r.id, meta: meta(r) })),
            note: "Accepted prepare-authored recovery + raw/wire contrast. Not merely a phase label or a real backend limit test." })
        await finish(h)
    }
}
async function failureVisibility() {
    const id = "failureVisibility", sid = await create("a6-zero", "floor"), usage = 56000
    try {
        const seed = await begin(sid, "failure-seed", "floor")
        await finish(seed, "A6 plain seed; no tool request.", usage)
        const from = events.length, rejected = await begin(sid, "failure-context", "floor"), owner = await status(sid)
        // No tool/Task source or management call exists: collectCandidates is empty,
        // tier zero has no queue, and floor.ts319–321 offers no batch in either mode.
        const population = (rows: any[]) => rows.length >= 3 && rows.every((m) => ["user", "assistant", "synthetic"].includes(m.type) &&
            !(m.content ?? []).some((part: any) => part.type === "tool"))
        const before = await pages(sid)
        const zeroBefore = population(before) && (rejected.body.messages ?? []).every((m: any) => m.role !== "tool" && !(m.tool_calls?.length))
        // Do not use send(): there must be NO next-request arm/recovery allowance.
        await fixture("POST", "reply", { n: rejected.entry.n, plan: { httpError: "context-length" } })
        const ended = await event((e) => e.seq >= from && e.data?.sessionID === sid &&
            /^session\.execution\.(succeeded|failed|interrupted)$/.test(e.type), id + " terminal")
        await idle(sid)
        const after = await pages(sid), provider = await fixture("GET", "state"), error = ended.data.error
        let rejection: any; try { rejection = JSON.parse(error?.response?.body ?? "null") } catch { /* not a recognized witness */ }
        const checks = { zeroCandidatesAndQueue: zeroBefore && population(after),
            enrolled: owner.enrolled === true && owner.status === "active",
            boundedNativeUsage: before.filter((m: any) => m.type === "assistant" && m.tokens?.input === usage && m.tokens?.cache?.read === 0 && m.tokens?.cache?.write === 0).length === 1,
            visibleFailedReason: ended.type === "session.execution.failed" && error?.type === "provider.invalid-request" && error.status === 400 &&
                error.message === "A6 controlled context rejection" && rejection?.error?.code === "context_length_exceeded",
            noSuccessfulRecovery: !events.some((e) => e.seq >= from && e.data?.sessionID === sid && e.type === "session.execution.succeeded") &&
                provider.entries.filter((e: Entry) => ["failure-seed", "failure-context"].includes(e.arm.story)).length === 2 && provider.faults.length === 0,
            noOverflowDirective: !(content(rejected.body) + after.map((m: any) => m.text ?? flat(m.content)).join("\n")).includes("OVERFLOW-THRESHOLD.") }
        const projection = collectDiagnostics().filter((r) => r.file.endsWith(`_${sid}.log`) && r.line.includes("Overflow projection"))
        const crossed = projection.some((r) => { const figure = Number(r.fields.nextRequestEstimate), threshold = Number(r.fields.triggerThreshold)
            return Number.isFinite(figure) && Number.isFinite(threshold) && threshold > 0 && figure > threshold })
        const verdict = Object.values(checks).some((value) => value !== true) ? "FAIL" : crossed ? "PASS" : "NOT_ESTABLISHED"
        const detail = { sid, usage, requests: [seed.entry, rejected.entry], before, after, checks, projection, crossed, terminal: ended,
            floorBasis: "Executed zero-tool/Task/queue population + active owner + source invariant; no record-absence-only acceptance or direct mode telemetry claim",
            lateTrace: "Existing Core warning: context late floor committed nothing. Supervisor buffers Core stderr until teardown; retained for external corroboration, no new sink.",
            limits: "Controlled usage, not billing/cognition. Ordinary capacity phase is permitted. Unrun assets establish no Native behavior." }
        dump("failure-visibility.json", detail); observations.push({ type: id, ...detail }); clauseVerdicts.push({ id, verdict })
        if (verdict !== "PASS") required(id, verdict, "Zero-candidate context rejection did not qualify all visibility/P-boundary evidence", detail)
    } catch (error) {
        const status = String(error).startsWith("Error: SSE deadline:") ? "NOT_ESTABLISHED" : "FAIL"
        required(id, status, "Isolated failure witness unavailable", String(error)); clauseVerdicts.push({ id, verdict: status })
    }
}
async function management() {
    const d = dataFile("distill.txt", productMarker("DISTILL_RAW"), 260), c = dataFile("compress.txt", productMarker("COMPRESS_RAW"), 260),
        p = dataFile("prune.txt", productMarker("PRUNE_RAW"), 60)
    const keepStart = productMarker("KEEP_BEGIN"), keepEnd = productMarker("KEEP_END")
    appendFileSync(path.join(input.project, d.file), `${keepStart}\nA6 exact kept line\n${keepEnd}\n`)
    const distillation = productMarker("DISTILL_PRODUCT") + "\n" + "Qualified mechanical distillation detail. ".repeat(180)
    const summary = productMarker("COMPRESS_PRODUCT") + "\n" + "Qualified mechanical compression detail. ".repeat(180)
    const sid = await create("a6-compact", "compact")
    await api("POST", `/api/session/${sid}/synthetic`, { text: productMarker("NATIVE_SYNTHETIC"), description: "A6 native synthetic input", resume: false })
    let h = await begin(sid, "manage", "compact")
    gate("synthetic.native-presented", content(h.body).includes(productMarker("NATIVE_SYNTHETIC")))
    const user = witness(h.body.messages.filter((m: any) => m.role === "user"), (m: any) => flat(m.content).includes(marker("manage") + " Controlled native fixture;"), { role: "user", content: marker("manage") + "X Controlled native fixture;" }, "main.user-label") as any
    // Consecutive user/synthetic IR may be lowered into one content array. Select
    // the label AFTER this human marker, never an adjacent synthetic's earlier tag.
    const userText = flat(user.content), userStart = userText.indexOf(marker("manage") + " Controlled native fixture;")
    const oldUser = /<icm-id>(msg\d+)<\/icm-id>/.exec(userText.slice(userStart))?.[1]
    assert(oldUser, "Actual first-user label missing")
    const rd = await read(h, d.file); h = rd.held
    const rc = await read(h, c.file); h = rc.held
    const rp = await read(h, p.file); h = rp.held
    h = (await command(h, "icm-cmd init-management")).held
    const browsed = await command(h, "icm-cmd enumerate tools"); h = browsed.held
    const dref = enumRef(browsed.output, rd.label), cref = enumRef(browsed.output, rc.label), pref = enumRef(browsed.output, rp.label)
    gate("management.distinct-targets", new Set([dref, cref, pref]).size === 3 && new Set([rd.label, rc.label, rp.label]).size === 3)
    const before = db(sid, "main-before-management")
    const invalid = h
    h = await send(h, { tool: "extract-distill", args: { targets: [{ id: dref, extractions: [{ startString: keepStart + "_wrong", endString: keepEnd }] }] } })
    gate("extraction.invalid-no-product", activeProducts(db(sid)).length === activeProducts(before).length && content(h.body).includes(d.sentinel),
        { assertion: "No product, not global revision invariance; other preparation/state writes may be legitimate" })
    gate("extraction.invalid-boundary-rejected", /not found|no match|could not|failed|missing/i.test(resultFor(h, invalid)), resultFor(h, invalid))
    const invalidQueue = await command(h, "icm-cmd queue-clear"); h = invalidQueue.held
    gate("extraction.invalid-not-staged", invalidQueue.output.includes("Queue is already empty."), invalidQueue.output)
    h = await send(h, { tool: "extract-distill", args: { targets: [{ id: dref, extractions: [{ startString: keepStart, endString: keepEnd }], distillation }] } })
    h = await send(h, { tool: "compress", args: { topic: "A6 explicit read arc", content: { startId: rc.label, endId: rc.label, summary } } })
    h = await send(h, { tool: "prune", args: { ids: [pref] } })
    gate("three-stages-not-applied", activeProducts(db(sid)).length === activeProducts(before).length && [d.sentinel, c.sentinel, p.sentinel].every((s) => content(h.body).includes(s)))
    const staged = db(sid, "main-three-staged"), stagedCalls = staged.parts.filter((v) => ["extract-distill", "compress", "prune"].includes(v.data.name))
    gate("three-stage-native-completion", stagedCalls.filter((v) => v.data.state?.status === "completed").length >= 3,
        { statuses: stagedCalls.map((v) => ({ name: v.data.name, status: v.data.state?.status })) })
    h = await send(h, { tool: "execute-management", args: { continuity: "A6 mechanical application; preserve this explicit fixture's identities and products." } })
    assertProducts(h, [productMarker("DISTILL_PRODUCT"), productMarker("COMPRESS_PRODUCT"), keepStart, keepEnd], [d.sentinel, c.sentinel, p.sentinel], "one-execute.provider-products")
    const applied = db(sid, "main-applied"), executor = inputItem(applied, "execute-management", "main.native-executor")
    gate("application.durable-products", activeProducts(applied).length >= 3 && activeProducts(applied).every((r) => r.author_message_id === executor.message_id))
    // The invalid extraction has no authored distillation; use content, not last-call guessing.
    const originalD = witness(applied.parts, (v) => v.data.name === "extract-distill" && v.data.state?.input?.targets?.[0]?.distillation === distillation,
        { data: { name: "extract-distill", state: { input: { targets: [{ distillation: distillation + "X" }] } } } }, "cp077.raw-distillation")
    const originalC = inputItem(applied, "compress", "cp077.raw-summary")
    gate("cp077.raw-authored-inputs-retained", originalC.data.state.input.content.summary === summary && originalD.data.state.input.targets[0].distillation === distillation)
    // CP-ctx-088 code review S1: the marker must name this call's own product block, and the preserved
    // `content` object must carry the stored range. A missing `content` or another block fails.
    const productC = activeProducts(applied).find((r) => meta(r)?.kind === "exact-compress" &&
        (meta(r)?.authored?.callId ?? r.body?.record?.meta?.authored?.callId) === originalC.call_id)
    const blockC = productC && meta(productC)?.blockId
    const rawC = originalC.data.state.input
    let placeholderLoads = 0
    for (let index = 0; index < 2; index++) {
        const dc = calls(h.body, "extract-distill").find((call: any) => call.id === originalD.call_id)
        const cc = calls(h.body, "compress").find((call: any) => call.id === originalC.call_id)
        // CP-ctx-088 C1: the applied compress call shows no `content.summary` and names its block in `applied_as`;
        // extract-distill keeps CP-083's in-field stub.
        const shownC = cc && argsOf(cc)
        const okay = dc && cc && argsOf(dc).targets[0].distillation === "[this text is a placeholder stub; the distillation was applied to this target]" &&
            typeof shownC.content === "object" && shownC.content !== null && !("summary" in shownC.content) &&
            shownC.content.startId === rawC.content.startId && shownC.content.endId === rawC.content.endId &&
            Number.isSafeInteger(blockC) && shownC.applied_as === `b${blockC}` && Object.keys(shownC).at(-1) === "applied_as"
        observations.push({ type: "cp077-input-hiding", n: h.entry.n, visible: Boolean(okay) })
        if (okay) { placeholderLoads++; break }
        h = (await command(h, "icm-cmd context-status")).held
    }
    gate("cp077.later-wire-placeholder", placeholderLoads === 1, { boundedAttempts: 2, notAUniversalBound: true })
    const stable = h
    for (let index = 0; index < 20; index++) {
        const prior = h; h = (await command(h, "icm-cmd context-status")).held
        prefixGate(prior, h, "compact.refuse-prefix-step-" + (index + 1))
    }
    const priorRetry = h
    h = await send(h, { httpError: 429 })
    prefixGate(priorRetry, h, "compact.retry-historical-prefix")
    gate("compact.retry-observed", events.some((e) => e.data?.sessionID === sid && /retry/i.test(e.type + JSON.stringify(e.data))), { sid, before: priorRetry.entry.n, after: h.entry.n })
    await finish(h)
    const parent = snapshotIdentity(db(sid))
    const after = (await api("POST", `/api/session/${sid}/fork`, {})).data.id as string; sessions.add(after)
    const beforeAuthor = (await api("POST", `/api/session/${sid}/fork`, { before: executor.message_id })).data.id as string; sessions.add(beforeAuthor)
    let child = await begin(after, "fork-after", "compact")
    assertProducts(child, [productMarker("DISTILL_PRODUCT"), productMarker("COMPRESS_PRODUCT")], [d.sentinel, c.sentinel, p.sentinel], "fork.after-inherits-products")
    gate("fork.after-preserves-label", content(child.body).includes(`<icm-id>${rd.label}</icm-id>`))
    // Compare only the settled historical parent prefix, before either child-specific user input.
    prefixGate(stable, child, "fork.historical-canonical-prefix")
    await finish(child)
    child = await begin(beforeAuthor, "fork-before", "compact")
    assertProducts(child, [d.sentinel, c.sentinel, p.sentinel], [productMarker("DISTILL_PRODUCT"), productMarker("COMPRESS_PRODUCT")], "fork.exclusive-before-author-negative")
    await finish(child)
    gate("fork.parent-unchanged", snapshotIdentity(db(sid)) === parent)
    await revertChild(after, { d, c, p, summary, distillation })
    gate("revert.parent-unchanged", snapshotIdentity(db(sid)) === parent)
    // The R50 transfer has its own synthetic root after restart. Never delete or
    // import this primary prefix/restart story to manufacture a transfer fixture.
    const exported = (await api("GET", `/api/experimental/session/${sid}/export`)).data
    dump("native-acf-export.json", exported)
    gate("native.export-real-records", exported.acfContext?.records?.length > 0 && exported.acfContext.labels && exported.messages.length > 0)
    return { sid, oldUser, rd, rc, rp, d, c, p, summary, distillation, executor: executor.message_id,
        stableBody: stable.body, sessions: [...sessions] }
}
async function revertChild(sid: string, expected: any) {
    const before = db(sid), execute = inputItem(before, "execute-management", "revert.actual-child-executor")
    const records = JSON.stringify(before.records)
    await api("POST", `/api/session/${sid}/revert/stage`, { messageID: execute.message_id, files: false })
    gate("revert.stage-no-record-deletion", JSON.stringify(db(sid).records) === records)
    await api("DELETE", `/api/session/${sid}/revert`)
    gate("revert.clear-restores-no-op", JSON.stringify(db(sid).records) === records)
    await api("POST", `/api/session/${sid}/revert/stage`, { messageID: execute.message_id, files: false })
    const started = Date.now(), targets = restorationTargets(before, expected)
    await api("POST", `/api/session/${sid}/revert/commit`)
    let prior = db(sid, "r77-idle-before-load")
    r77Probe = { sid, targets, loads: [], started }
    let h = await begin(sid, "revert-committed", "compact")
    assertProducts(h, [expected.d.sentinel, expected.c.sentinel, expected.p.sentinel],
        [productMarker("DISTILL_PRODUCT"), productMarker("COMPRESS_PRODUCT")], "revert.committed-raw-restored")
    let restored = false
    for (let load = 1; load <= 2; load++) {
        const d = calls(h.body, "extract-distill").find((c: any) => argsOf(c).targets?.[0]?.distillation === expected.distillation)
        const c = calls(h.body, "compress").find((c: any) => argsOf(c).content?.summary === expected.summary)
        restored = Boolean(d && c)
        const snapshot = db(sid, `r77-load-${load}`), binding = changedPreparedBinding(prior.readings, snapshot.readings)
        r77Probe.loads.push({ load, n: h.entry.n, rawSha256: h.entry.sha256, providerCapturedAt: h.entry.at,
            controllerObservedAfterMs: Date.now() - started, binding, restored: { "extract-distill": Boolean(d), compress: Boolean(c) } })
        prior = snapshot
        if (restored) break
        if (load < 2) h = (await command(h, "icm-cmd context-status")).held
    }
    // Qualification is evaluated after the independent clauses, with source log
    // metrics. Eventual load-two success cannot erase an eligible load-one miss.
    await finish(h); db(sid, "child-committed-revert")
}
function restorationTargets(snapshot: ReturnType<typeof db>, expected: any) {
    const masked = new Set(snapshot.records.filter((r) => r.retired_rev === null).flatMap((r) => r.supersedes))
    return ["extract-distill", "compress"].map((tool) => {
        const parts = snapshot.parts.filter((p) => p.data.type === "tool" && p.data.name === tool && (tool === "compress"
            ? p.data.state.input?.content?.summary === expected.summary : p.data.state.input?.targets?.[0]?.distillation === expected.distillation))
        if (parts.length !== 1) return { tool, unknown: "Raw authored-call selector was not unique", witnesses: parts.length }
        const part = parts[0], matches = (r: any) => r.retired_rev === null && !masked.has(r.id) && meta(r)?.kind === "applied-call" &&
            r.body?.record?.kind === "replace" && r.body.record.field === "tool.input" && r.body.record.target.messageID === part.message_id && r.body.record.target.callID === part.data.id
        const heads = snapshot.records.filter(matches)
        // Calibrate selection against the SAME record with a confusable call ID.
        if (heads.length !== 1 || matches({ ...heads[0], body: { record: { ...heads[0]?.body?.record, target: { messageID: part.message_id, callID: part.data.id + "X" } } } }))
            return { tool, unknown: "Applied-call input-head selector was not uniquely calibrated", witnesses: heads.length }
        return { tool, head: heads[0].id, messageID: part.message_id, callID: part.data.id }
    })
}
function changedPreparedBinding(before: any[], after: any[]) {
    const key = (r: any) => `${r.assistant_message_id}:${r.revision}:${r.attempt}`
    const old = new Set(before.map(key)), changed = after.filter((r) => !old.has(key(r)))
    // fe23 ContextPrepare.observe152–169 binds ONLY the final captured preparation,
    // before prepared/dispatch; the held fake request has not replied/retried.
    // A sole changed tuple in this idle-to-one-owned-request interval binds it.
    // Multiple/missing tuples are UNKNOWN, never guessed from newest row/position.
    return changed.length === 1 ? { established: true, ...changed[0], basis: "sole changed final-preparation tuple for the idle, exclusively driven session and one held ordinary request" }
        : { established: false, candidates: changed, reason: "Prepared-to-wire binding not unique" }
}
function restorationAssessment(probe: NonNullable<typeof r77Probe>, snapshot: ReturnType<typeof db>, diagnostics: any[]) {
    const rows = probe.targets.map((target) => {
        const head = snapshot.records.find((r) => r.id === target.head), retirement = head?.retired_rev
        const successor = snapshot.records.some((r) => r.retired_rev === null && r.body?.record?.field === "tool.input" &&
            r.body.record.target.messageID === target.messageID && r.body.record.target.callID === target.callID)
        const metrics = diagnostics.filter((r) => r.line.includes("ICM applied-call restoration included in prepared load") &&
            r.fields?.sessionID === probe.sid && r.fields.head === target.head && r.fields.row === target.messageID && r.fields.call === target.callID &&
            Number(r.fields.acceptedRevision) === retirement).map((r) => ({ raw: r.line, file: r.file,
                pendingPreparedCount: Number(r.fields.count), acceptedMs: Number(r.fields.acceptedMs), visibleMs: Number(r.fields.visibleMs), preparedRevision: Number(r.fields.preparedRevision) }))
        const metric = metrics.length === 1 && Number.isSafeInteger(metrics[0].pendingPreparedCount) && metrics[0].pendingPreparedCount >= 0 &&
            Number.isFinite(metrics[0].acceptedMs) && metrics[0].acceptedMs >= 0 && Number.isFinite(metrics[0].visibleMs) && metrics[0].visibleMs >= metrics[0].acceptedMs ? metrics[0] : undefined
        const loads = probe.loads.map((load) => ({ ...load, visible: load.restored[target.tool],
            eligible: !target.unknown && load.binding.established && Number.isSafeInteger(retirement) && retirement >= 0 && !successor
                ? load.binding.revision >= retirement : undefined }))
        const firstEligible = loads.find((load) => load.eligible === true)
        return { ...target, retirementRevision: retirement, metrics: metric ?? { status: "UNKNOWN", reason: "No unique source-observer latency/pending count tied to this exact retirement" },
            loads, firstEligibleRequest: firstEligible?.n, failed: Boolean(firstEligible && !firstEligible.visible),
            established: !target.unknown && loads.every((load) => load.eligible !== undefined) && Boolean(firstEligible?.visible) && Boolean(metric) }
    })
    const verdict: "FAIL" | "PASS" | "NOT_ESTABLISHED" = rows.some((r) => r.failed) ? "FAIL" : rows.length === 2 && rows.every((r) => r.established) ? "PASS" : "NOT_ESTABLISHED"
    return { id: "R77", rows, verdict,
        scope: "Retired-head revision in the captured preparation is the proved eligibility boundary; earlier captured revisions may legitimately lag one request. Observer latency/pending count is captured-load timing, not provider dispatch or generic preRender/A4. Controller elapsed time includes fixture/HTTP overhead. Unknown binding/retirement/metrics cannot pass." }
}
function rawProviderBytes(entry: Entry) {
    assert.match(entry.filename, /^request-\d{4,}\.raw\.json$/)
    const filename = path.join(captures, entry.filename), bytes = readFileSync(filename), digest = sha(bytes)
    assert.equal(digest, entry.sha256, "PR05 raw provider capture hash changed")
    assert.equal(bytes.length, entry.bytes, "PR05 raw provider capture length changed")
    return { bytes, metadata: { n: entry.n, path: filename, byteLength: bytes.length, sha256: digest, capturedAt: entry.at } }
}
function compareProviderBytes(before: Entry, after: Entry) {
    const a = rawProviderBytes(before), b = rawProviderBytes(after)
    // Payloads are NEVER parsed, normalized, patched or reserialized here.
    return { before: a.metadata, after: b.metadata, byteEqual: a.bytes.equals(b.bytes), method: "Buffer.equals on raw HTTP body files" }
}
async function pr05Route(h: Held) {
    try {
        // Public, location-scoped runtime model inventory, not a model-name policy guess.
        const catalog = await api("GET", "/api/model")
        const models = (Array.isArray(catalog.data) ? catalog.data : []).filter((m: any) =>
            m.providerID === "a6-fake" && m.id === h.model && m.modelID === h.body.model)
        const model = models.length === 1 ? models[0] : undefined
        const local = typeof catalog.location?.directory === "string" && path.resolve(catalog.location.directory).toLowerCase() === path.resolve(input.project).toLowerCase()
        return { established: Boolean(local && model?.settings?.notices?.requestOnly === "refuse"), request: h.entry.n,
            location: catalog.location, providerID: model?.providerID, id: model?.id, servingAPIModel: h.body.model,
            explicitRequestOnly: model?.settings?.notices?.requestOnly, policySource: "explicit user setting when established",
            source: "fe23 model-resolver.ts488 -> session/notice.ts94–98: serving-model explicit requestOnly precedes plugin default" }
    } catch (error) { return { established: false, request: h.entry.n, reason: String(error) } }
}
async function pr05After(main: any, h: Held) {
    try {
        const before = main.pr05Before, policy = await pr05Route(h)
        if (!before?.entry) throw new Error("Missing pre-restart PR05 capture metadata")
        const oldRows = new Set(before.rows.map((r: any) => r.id)), rows = await pages(h.sid)
        const addedRows = rows.filter((r: any) => !oldRows.has(r.id)).map((r: any) => ({ id: r.id, type: r.type }))
        const comparison = compareProviderBytes(before.entry, h.entry)
        const history = compareRestartHistory(main.preRestartBody, h.body, promptFor("resume"))
        const refuse = before.policy.established === true && policy.established === true
        const qualifiers = { sameSession: before.sid === h.sid,
            sameServingModel: before.entry.arm.model === h.entry.arm.model && main.preRestartBody?.model === h.body.model,
            addedRows }
        const comparable = refuse && qualifiers.sameSession && qualifiers.sameServingModel && history.established
        const verdict = !comparable ? "NOT_ESTABLISHED" :
            history.historyEqual && history.systemEqual && history.noRequestOnly ? "PASS" : "FAIL"
        const detail = { id: "PR05", verdict, comparison, history,
            beforePolicy: before.policy, afterPolicy: policy, observedRefuseBoth: before.policy.established === true && policy.established === true,
            qualifiers: { ...qualifiers, sourceEstablishedComparable: comparable, newPromptExpected: true },
            sourceBoundary: "Director R84: the public new resume prompt is intentional. Its preceding history and system must match; no request-only tail or extra content in that prompt is permitted.",
            scope: "Canonical Native OpenAI-compatible message/system bytes, retaining all history fields, IDs and string whitespace. Full raw HTTP-body Buffer.equals remains a provenance diagnostic, not an identical-request obligation. No history/system text is stripped or patched; no Claude cache/thinking claim." }
        dump("pr05-byte-comparison.json", detail); observations.push(detail)
        clauseVerdicts.push({ id: "PR05", verdict })
        if (verdict !== "PASS") required("PR05", verdict,
            "Refuse restart history/system/no-request-only evidence did not qualify; see pr05-byte-comparison.json", detail)
    } catch (error) {
        required("PR05", "NOT_ESTABLISHED", "Refuse-route raw-byte/comparability evidence unavailable", String(error))
        clauseVerdicts.push({ id: "PR05", verdict: "NOT_ESTABLISHED" })
    }
}
async function prepareRestart(main: any) {
    let h = await begin(main.sid, "restart-stage", "compact")
    h = (await command(h, "icm-cmd init-management")).held
    const promoted = await command(h, "icm-cmd promote " + main.oldUser); h = promoted.held
    gate("restart.old-user-grant-was-live", /promot/i.test(promoted.output) && !/not promotable|cannot promote|not eligible/i.test(promoted.output), promoted.output)
    const file = dataFile("restart-draft.txt", productMarker("RESTART_RAW"), 40)
    const output = await read(h, file.file); h = output.held
    const en = await command(h, "icm-cmd enumerate tools"); h = en.held
    const ref = enumRef(en.output, output.label)
    h = await send(h, { tool: "prune", args: { ids: [ref] } })
    gate("restart.draft-still-raw", content(h.body).includes(file.sentinel))
    const phase = await command(h, "icm-cmd context-status"); h = phase.held
    gate("restart.phase-live-before-stop", /ICM · MANAGEMENT PHASE/.test(phase.output), phase.output)
    const queued = await command(h, "icm-cmd enumerate tools"); h = queued.held
    gate("restart.queue-live-before-stop", queued.output.split("\n").some((line) => line.trimStart().startsWith(ref + " ") && line.includes("queued: prune")), { ref, output: queued.output })
    const snap = db(main.sid, "restart-before-stop")
    const pr05Before = { sid: main.sid, entry: h.entry, policy: await pr05Route(h), raw: rawProviderBytes(h.entry).metadata,
        rows: snap.messages.map((r) => ({ id: r.id, type: r.type })), generation: input.generation }
    dump("pr05-before.json", pr05Before)
    dump("walk-state.json", { ...main, pr05Before, sessions: [...sessions], cursor, restartDraft: file, draftRef: ref,
        heldRequest: h.entry.n, heldSha256: h.entry.sha256, preRestartBody: h.body,
        productRecordIDs: activeProducts(snap).map((r) => r.id), phaseWasIntentionallyHeld: true })
    dump("restart-held.json", { n: h.entry.n, sid: main.sid, run: input.run, pid: input.corePid, generation: input.generation,
        fact: "Native prune staged; provider request held. Do not finish the turn (that could discard phase/queue before restart)." })
    // Intentionally NO provider reply or idle: supervisor stops only its exact Core,
    // proves its exit and abandons this one captured fake request using that receipt.
}
async function nativeCompact(main: any) {
    const h = await begin(main.sid, "native-compact", "compact")
    await finish(h)
    await completeCompaction(main.sid, "native-compact", (compact) =>
        assertProducts(compact, [productMarker("DISTILL_PRODUCT"), productMarker("COMPRESS_PRODUCT")],
            [main.d.sentinel, main.c.sentinel, main.p.sentinel], "native.compact-managed-not-raw"))
}
async function completeCompaction(sid: string, story: string, check: (compact: Held) => void) {
    const id = await arm(story, "aux", "compact")
    await api("POST", `/api/session/${sid}/compact`, {})
    const compact = await next(id, sid, story, "aux")
    check(compact)
    // Satisfy the native template on the first aux response; any nudge is a new,
    // unexpected request and fails rather than consuming an ordinary script step.
    const continuationID = await arm(story, "compact")
    await fixture("POST", "reply", { n: compact.entry.n, plan: { text: compactionSummary(story), promptTokens: 20000 } })
    const waiting = fixture("GET", "next?" + new URLSearchParams({ after: String(cursor), arm: continuationID })).then((entry) => ({ kind: "request" as const, entry }))
    const stopped = idle(sid).then(() => ({ kind: "idle" as const }))
    const outcome = await Promise.race([waiting, stopped])
    if (outcome.kind === "request") {
        const again = await next(continuationID, sid, story, "compact")
        await finish(again)
    } else {
        await fixture("POST", "cancel-arm", { id: continuationID, reason: "native compaction became idle without ordinary continuation" })
    }
    const snapshot = db(sid, story + "-compact-completed")
    gate("native.compact-completed-row", snapshot.messages.some((r) => r.type === "compaction" && r.data.status === "completed"))
    return snapshot
}
function compactionSummary(story: string) {
    // Exact fe23 SUMMARY_TEMPLATE headings, including case. An aux nudge remains
    // an unexpected aux request, NOT an ordinary continuation we silently accept.
    return `## Objective\n- ${marker(story)} Continue the private mechanical fixture.\n\n## Requirements\n- Use only this fixture and its advertised native tools.\n\n## Decisions\n- Preserve fixture identity and recorded evidence.\n\n## Work State\n### Completed\n- Native history captured.\n### Active\n- Remaining mechanical checks.\n### Blocked\n- (none)\n\n## Next Move\n1. Continue the controller's next declared fixture action.\n\n## Relevant Files\n- (none)\n\n## Important Context\n- Controlled fake replies and usage do not establish cognition or billing.`
}
function r50Facts(snapshot: ReturnType<typeof db>) {
    const row = snapshot.state.length === 1 ? snapshot.state[0] : undefined
    const blob = row?.state
    const completed = snapshot.messages.filter((r) => r.type === "compaction" && r.data.status === "completed")
    const latest = completed.length ? Math.max(...completed.map((r) => r.seq)) : undefined
    if (!row || row.owner !== "icm" || row.state_version !== 1 || blob?.schema !== "icm.v2.state/1" || latest === undefined ||
        !Object.hasOwn(row, "fork_parent") || !Object.hasOwn(row, "fork_through")) return undefined
    // fe23 ContextStore.session exposes view.fork iff BOTH stored fields exist;
    // ContextView.view forwards that fact unchanged. This is raw private-session
    // SQL evidence of the actual public view's fork fact, not an event-name guess.
    const fork = row.fork_parent === null || row.fork_through === null ? undefined : { parent: row.fork_parent, through: row.fork_through }
    return { row, blob, L: latest, M: blob.compactionProcessedSeq, fork }
}
function canaryRetained(blob: any, canary: any): boolean {
    return blob?.initManagementUsedThisEpoch === true && !!blob.initControlRecord && !!canary &&
        ["messageID", "seq", "callID", "source", "epoch", "used"].every((key) => blob.initControlRecord[key] === canary[key])
}
function forcedForeignExport(original: any, writer: string) {
    const blob = original.acfContext?.session?.state
    assert(blob?.schema === "icm.v2.state/1" && original.acfContext.session.state_version === 1)
    assert.equal(blob.writerSessionID, original.info.id, "Forced fixture must start as its native current writer")
    assert(typeof writer === "string" && writer.length > 0 && writer !== original.info.id)
    const modified = structuredClone(original)
    modified.acfContext.session.state.writerSessionID = writer
    const reversed = structuredClone(modified)
    reversed.acfContext.session.state.writerSessionID = blob.writerSessionID
    assert.deepEqual(reversed, original, "Only opaque K8 writerSessionID may change")
    return { modified, diff: { fixture: "FORCED foreign-writer export, not naturally generated transfer", schemaPreservation: "nonempty string replaces a nonempty string; native format, IDs, seqs, graphs and all other fields unchanged",
        changes: [{ path: "/acfContext/session/state/writerSessionID", before: blob.writerSessionID, after: writer }] } }
}
async function nativeR50() {
    const sid = await create("a6-zero", "compact") // independent root, never forked from the main story
    const knownWriter = await create("a6-zero", "compact")
    let writer = await begin(knownWriter, "r50-known-writer", "compact")
    writer = (await command(writer, "icm-cmd context-status")).held
    await finish(writer)
    gate("r50.known-fixture-writer", db(knownWriter).state[0]?.state?.writerSessionID === knownWriter)
    await api("POST", `/api/session/${sid}/synthetic`, { text: productMarker("R50_SYNTHETIC"), resume: false })
    let h = await begin(sid, "r50-source", "compact"); await finish(h)
    await completeCompaction(sid, "r50-source", (compact) => gate("r50.compaction-real-synthetic-input", content(compact.body).includes(productMarker("R50_SYNTHETIC"))))
    h = await begin(sid, "r50-seed-canary", "compact")
    h = (await command(h, "icm-cmd init-management")).held
    const seed = r50Facts(db(sid, "r50-seed-canary"))
    if (!seed || seed.fork || seed.blob.writerSessionID !== sid) {
        required("R50", "NOT_ESTABLISHED", "Native completed-compaction fixture did not expose version-1 K8/current writer and a provable absent fork fact; see r50-seed-canary.db.json. No opaque fixture edit/import was attempted.")
        await finish(h); return
    }
    // The record's used field is the PRIOR capability state (command-services.ts),
    // not this command's success bit. The actual canary is initManagementUsedThisEpoch
    // plus the native record; the first post-compaction entry records prior=false.
    gate("r50.native-producer-canary-M-equals-L", seed.M === seed.L && seed.blob.initManagementUsedThisEpoch === true && seed.blob.initControlRecord?.source === "tool" && seed.blob.initControlRecord.used === false,
        { sid, L: seed.L, M: seed.M, init: seed.blob.initControlRecord, fork: seed.fork ?? null })
    const canary = structuredClone(seed.blob.initControlRecord)
    await finish(h)
    const ownExport = (await api("GET", `/api/experimental/session/${sid}/export`)).data
    dump("r50-own-original-export.json", ownExport)
    if (ownExport.acfContext?.session?.state?.schema !== "icm.v2.state/1" || ownExport.acfContext.session.state_version !== 1 ||
        ownExport.acfContext.session.fork_parent !== null || ownExport.acfContext.session.fork_through !== null) {
        required("R50", "NOT_ESTABLISHED", "Public export did not carry the established native K8/no-fork fields; see r50-own-original-export.json. No foreign fixture was fabricated."); return
    }
    const reimport = async (exported: any, name: string) => {
        assert.equal(exported.info.id, sid); assert(exported.info.parentID == null)
        assert(exported.acfContext.session.fork_parent === null && exported.acfContext.session.fork_through === null)
        await idle(sid); db(sid, name + "-before-delete")
        // Sole deletion authority: this function's independent owned root ID.
        // Its unchanged export/raw evidence is retained before native collision removal.
        await api("DELETE", `/api/session/${sid}`)
        const imported = (await api("POST", "/api/experimental/session/import", { ...exported, location: { directory: input.project } })).data
        gate(name + ".same-raw-session-id", imported.id === sid)
    }
    await reimport(ownExport, "r50-own-import")
    h = await begin(sid, "r50-own-load", "compact")
    const own = r50Facts(db(sid, "r50-own-negative"))
    gate("r50.same-writer-M-equals-L-negative", own && !own.fork && own.M === own.L && own.blob.writerSessionID === sid && canaryRetained(own.blob, canary))
    await finish(h)
    const original = (await api("GET", `/api/experimental/session/${sid}/export`)).data
    const foreign = forcedForeignExport(original, knownWriter)
    dump("r50-foreign-original-export.json", original)
    dump("r50-foreign-modified-export.json", foreign.modified)
    dump("r50-foreign-field-diff.json", foreign.diff)
    gate("r50.forced-single-opaque-field", original.acfContext.session.state.compactionProcessedSeq === seed.L &&
        canaryRetained(original.acfContext.session.state, canary) && foreign.diff.changes.length === 1, foreign.diff)
    await reimport(foreign.modified, "r50-forced-foreign-import")
    h = await begin(sid, "r50-foreign-load1", "compact")
    const reset = r50Facts(db(sid, "r50-foreign-first-load"))
    gate("r50.foreign-NoFork-M-equals-L-reset", reset && !reset.fork && reset.L === seed.L && reset.M === seed.L &&
        reset.blob.writerSessionID === sid && reset.blob.initManagementUsedThisEpoch === false && reset.blob.initControlRecord === null,
        { qualification: foreign.diff.fixture, L: seed.L, M: seed.L, H: -1, before: canary, after: reset?.blob })
    // Re-arm through the REAL native command. A repeated full reset on either
    // subsequent own-stamped preparation would erase this discriminating canary.
    h = (await command(h, "icm-cmd init-management")).held
    const rearmed = r50Facts(db(sid, "r50-rearmed"))
    gate("r50.real-canary-rearmed", rearmed?.blob.initManagementUsedThisEpoch === true && rearmed.blob.initControlRecord?.source === "tool" && rearmed.blob.initControlRecord.used === false)
    const nextCanary = structuredClone(rearmed!.blob.initControlRecord), rearmedRequest = h.entry.n
    h = (await command(h, "icm-cmd context-status")).held
    const settled = r50Facts(db(sid, "r50-own-stamped-next-load"))
    gate("r50.no-repeated-reset-on-own-load", settled && settled.blob.writerSessionID === sid && settled.M === settled.L && canaryRetained(settled.blob, nextCanary),
        { preparedRequests: [rearmedRequest, h.entry.n], note: "Reset effects observed via native canary, not an invisible function-call counter" })
    await finish(h)
    const parent = snapshotIdentity(db(sid))
    const child = (await api("POST", `/api/session/${sid}/fork`, {})).data.id as string; sessions.add(child)
    h = await begin(child, "r50-immediate-fork", "compact")
    const fork = r50Facts(db(child, "r50-immediate-parent-fork-negative"))
    gate("r50.immediate-parent-through-negative", fork && fork.fork?.parent === sid && fork.fork.through >= seed.L && fork.M === seed.L &&
        fork.blob.initManagementUsedThisEpoch === true && fork.blob.initControlRecord?.used === nextCanary.used && fork.blob.initControlRecord.seq === nextCanary.seq,
        { immediateParent: sid, L: seed.L, fork: fork?.fork, init: fork?.blob.initControlRecord })
    await finish(h)
    gate("r50.fork-parent-unchanged", snapshotIdentity(db(sid)) === parent)
    observations.push({ type: "R50-forced-foreign-NoFork", sid, knownWriter, L: seed.L, M: seed.L, H: -1,
        nativeImport: true, opaqueFieldEdits: foreign.diff.changes, qualification: foreign.diff.fixture,
        scope: "Observed conservative reset effects and re-armed own-load/fork controls; naturally generated foreign transfer and internal reset call counts are not claimed" })
    clauseVerdicts.push({ id: "R50", verdict: "PASS", qualification: "FORCED opaque writer field; public Native producer/import and no-fork controls" })
}
async function afterRestart() {
    const main = JSON.parse(readFileSync(stateFile, "utf8"))
    for (const sid of main.sessions) sessions.add(sid)
    cursor = main.cursor
    const receipt = JSON.parse(readFileSync(path.join(input.root, "launch", "restart-proof.json"), "utf8"))
    gate("restart.exact-old-core-exit-receipt", receipt.exited === true &&
        (receipt.old.pid !== input.corePid || receipt.old.birth !== input.coreBirth) && receipt.database === input.database)
    let h = await begin(main.sid, "resume", "compact")
    await pr05After(main, h)
    prefixGate({ body: main.preRestartBody, entry: { n: main.heldRequest } } as Held, h, "restart.historical-canonical-prefix")
    assertProducts(h, [productMarker("DISTILL_PRODUCT"), productMarker("COMPRESS_PRODUCT"), main.restartDraft.sentinel],
        [main.d.sentinel, main.c.sentinel, main.p.sentinel], "restart.products-and-unapplied-draft")
    gate("restart.stable-surviving-label", content(h.body).includes(`<icm-id>${main.rd.label}</icm-id>`) && content(h.body).includes(`<icm-id>${main.oldUser}</icm-id>`))
    const first = await command(h, "icm-cmd context-status"); h = first.held
    gate("restart.phase-not-restored", /ICM · WORK PHASE/.test(first.output) && !/MANAGEMENT PHASE/.test(first.output), first.output)
    h = (await command(h, "icm-cmd init-management")).held
    const cleared = await command(h, "icm-cmd queue-clear"); h = cleared.held
    gate("restart.queue-not-restored", /no .*queued|queue.*empty|no staged|nothing.*clear/i.test(cleared.output), cleared.output)
    const before = activeProducts(db(main.sid)).map((r) => r.id), negative = h
    h = await send(h, { tool: "compress", args: { topic: "A6 grant negative", content: { startId: main.oldUser, endId: main.oldUser, summary: productMarker("GRANT_NEGATIVE") } } })
    gate("restart.promotion-not-restored", !content(h.body).includes(productMarker("GRANT_NEGATIVE")) &&
        resultFor(h, negative).includes("Nothing to compress in range") &&
        JSON.stringify(activeProducts(db(main.sid)).map((r) => r.id)) === JSON.stringify(before), { oldUser: main.oldUser, protected: true, result: resultFor(h, negative) })
    const negativeQueue = await command(h, "icm-cmd queue-clear"); h = negativeQueue.held
    gate("restart.grant-negative-not-staged", negativeQueue.output.includes("Queue is already empty."), negativeQueue.output)
    const fresh = db(main.sid, "restart-restored")
    gate("restart.decisions-not-only-text", main.productRecordIDs.every((id: string) => activeProducts(fresh).some((r) => r.id === id)))
    // No management application is needed for these negatives. Clear the empty
    // queue then end; compact's ordinary final boundary closes the transient phase.
    await finish(h)
    await nativeCompact(main)
    await nativeR50()
    await failureVisibility()
}
function parseLogFields(line: string): Record<string, string> {
    // Logger.write258 + formatData203–225: scalar key=value tokens, NOT JSON.
    // Only scalar producer fields are used; retain the whole line alongside them.
    const tail = line.split(" | ").slice(1).join(" | ")
    return Object.fromEntries([...tail.matchAll(/(?:^|\s)([A-Za-z][A-Za-z0-9_]*)=([^\s]+)/g)].map((m) => [m[1], m[2]]))
}
function collectDiagnostics() {
    const selected: any[] = []
    const walk = (directory: string) => {
        if (!existsSync(directory)) return
        for (const item of readdirSync(directory, { withFileTypes: true })) {
            assert(!item.isSymbolicLink(), "Private diagnostics link refused")
            const file = path.join(directory, item.name)
            if (item.isDirectory()) walk(file)
            else if (item.name.endsWith(".log")) {
                const lines = readFileSync(file, "utf8").split(/\r?\n/)
                for (const line of lines) {
                    const own = /ICM applied-call restoration (?:pending past one prepared attempt|included in prepared load)|ICM applied-call restoration deferred/.test(line)
                    const other = !own && /preRender|pre-render|hook.*(?:budget|timeout)|restore selection|row capture failed/i.test(line)
                    const policy = /Protection \(effective\)|Enrolled context-awareness|effectiveAccumulation|configuration|Overflow/.test(line)
                    if (own || other || policy) selected.push({ file, class: own ? "R77-own-restoration" : other ? "other-preRender-or-owner" : "policy-or-floor", line, fields: parseLogFields(line) })
                }
            }
        }
    }
    // Only this private fixture's diagnostics. No production/home log discovery.
    // CP-ctx-100: the new root under the data folder; runs before it kept logs under config.
    dump(`diagnostics-${input.phase}.json`, { rows: selected, note: "Wire visibility is measured independently above. A missing diagnostic is unknown, never evidence of no delay. A6 timings are diagnostic, not A4." })
    return selected
}
let failure: unknown
try {
    await startEvents()
    const info = await api("GET", "/api/info")
    gate("controller.exact-serving-pid", info.pid === input.corePid)
    if (input.phase === "before-restart") {
        await disabledAndCheckpoint()
        await deliveryPair()
        await floorPair()
        const main = await management()
        await prepareRestart(main)
    } else await afterRestart()
    const provider = await fixture("GET", "state")
    gate("provider.no-unclassified-consumption", provider.faults.length === 0 && provider.entries.length > 0 && provider.entries.every((e: any) => e.arm?.id && ["ordinary", "compact"].includes(e.arm.mode)))
    const network = readdirSync(captures).filter((name) => /^network-\d+\.jsonl$/.test(name)).flatMap((name) =>
        readFileSync(path.join(captures, name), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)))
    gate("guard.no-unplanned-blocks", !network.some((row) => row.intent === "walk" && row.allowed === false),
        network.filter((row) => row.intent === "walk" && row.allowed === false))
    if (input.phase === "after-restart") gate("provider.no-unanswered-or-unused-plan", provider.held.length === 0 && !provider.armed, provider)
    gate("controller.sse-healthy", !sseFailure)
} catch (error) {
    failure = { error: String(error), stack: (error as Error).stack }
    dump(`failure-${input.phase}.json`, failure)
    console.error(JSON.stringify(failure))
} finally {
    eventAbort?.abort()
    let diagnostics: any[] = []
    try { diagnostics = collectDiagnostics() } catch (error) { observations.push({ diagnosticsFailure: String(error) }) }
    if (r77Probe) {
        try {
            const assessment = restorationAssessment(r77Probe, db(r77Probe.sid, "r77-final-records"), diagnostics)
            observations.push(assessment); clauseVerdicts.push({ id: "R77", verdict: assessment.verdict })
            dump("r77-restoration-witness.json", assessment)
            if (assessment.verdict !== "PASS") required("R77", assessment.verdict, "First-eligible restoration / source timing evidence did not qualify; see r77-restoration-witness.json", assessment)
        } catch (error) { required("R77", "NOT_ESTABLISHED", "Restoration assessment unavailable", String(error)) }
    }
    if (input.phase === "after-restart" && !clauseVerdicts.some((c) => c.id === "failureVisibility")) required("failureVisibility", "NOT_ESTABLISHED", "Isolated failure clause was not reached")
    if (input.phase === "after-restart" && !clauseVerdicts.some((c) => c.id === "PR05")) required("PR05", "NOT_ESTABLISHED", "Refuse restart history/system/no-request-only evidence was not reached")
    for (const row of requiredOutstanding) if (!clauseVerdicts.some((c) => c.id === row.id)) clauseVerdicts.push({ id: row.id, verdict: row.status })
    const outcome = verdictOf(!failure && gates.length > 0 && gates.every((g) => g.ok), requiredOutstanding)
    dump(`walk-${input.phase}.json`, { phase: input.phase, run: input.run, pid: process.pid, coreCommit: input.coreCommit,
        candidate: input.candidate, gates, owed, requiredOutstanding, clauseVerdicts, observations, sessions: [...sessions], cursor, failure,
        ...outcome, functionalMeaning: "Controlled HTTP/tool walk completed without unexpected protocol/assertion failure; required-clause verdicts are independent and mandatory for PASS",
        limits: ["Forced fake replies and usage; no cognition, token/cache/billing or encrypted-Claude claim", "No A4 mode, resource queue, model polling, SDK fallback, M3 converter, real provider or home service"] })
}
// Exit 2 is a completed mechanical walk with required evidence missing/failed.
// The supervisor still executes independent restart clauses but cannot pass A6.
process.exit(failure || !gates.length || gates.some((g) => !g.ok) ? 1 : requiredOutstanding.length ? 2 : 0)
