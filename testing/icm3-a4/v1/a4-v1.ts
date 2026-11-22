// Author: Partner-Opus 2026-11-06T04:45-06:00
// ICM 2.x/v1 baseline for A4. The REAL v1 plugin (canonical 7e205dda, owned git archive under the
// A4 root; never the production checkout) is driven through OpenCode v1's per-step hook sequence
// (acf-main f92dc860: Plugin.transformMessages -> LLMRequestPrep.prepare system.transform ->
// chat.params) over the same content the A4 v2 setup built. The v2 DB is read once, read-only.
// The host's history copy is untimed (v1 host cost); ICM's own hook wall time is timed, as the v1
// host's own "barrier cost" line times it. Test-only.
import { Database } from "bun:sqlite"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const env = process.env
const root = env.A4_ROOT ?? ""
if (!/^C:\\ai-work\\testing\\_test-runs\\icm3-a4-[a-z0-9-]+$/i.test(root)) throw new Error("Unsafe A4_ROOT")
const plan = JSON.parse(readFileSync(env.A4_PLAN!, "utf8"))
const sp = plan.sessions[0]
const sessionID: string = sp.id
const runID = env.A4_RUN_ID ?? "manual"
const label = env.A4_LABEL ?? "v1"
const now = () => performance.now()
const log = (line: string) => appendFileSync(path.join(root, `progress-${runID}.log`), `${new Date().toISOString()} ${line}\n`)
const stats = (input: number[]) => {
  const sorted = [...input].sort((a, b) => a - b)
  const at = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] : null)
  return { n: sorted.length, mean: sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : null,
    p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted.at(-1) ?? null }
}
const line = "  const value = inspect(record.path, { depth: 4, rows: [1, 2, 3], status: 'ok' }) // a4\n"
const payload = (length: number, seed: string) =>
  `${seed}\n` + line.repeat(Math.ceil(length / line.length)).slice(0, Math.max(0, length - seed.length - 1))
const plant = env.A4_PLANT

// ---------- the v2 history, converted to v1 WithParts (9d75c74 message-v2 form, as A1's nativeForm) ----------
// A4V1_STAGE: all (replay + restart + measure in one process), replay (persist the replayed history
// and exit; v1's own sidecar persists in the private XDG), measure (a new process: a true cold start).
const stage = env.A4V1_STAGE ?? "all"
const stateFile = path.join(root, `v1state-${label}.ndjson`)
type V2Row = { id: string; type: string; seq: number; time_created: number; data: string }
let rows: V2Row[] = []
let partRows: { message_id: string; ordinal: number; data: string }[] = []
if (stage !== "measure") {
  const source = new Database(env.A4V1_SOURCE!, { readonly: true })
  process.on("exit", () => source.close(true))
  rows = source.query("SELECT id, type, seq, time_created, data FROM session_message WHERE session_id=? ORDER BY seq").all(sessionID) as V2Row[]
  partRows = source.query("SELECT message_id, ordinal, data FROM session_part WHERE session_id=? ORDER BY message_id, ordinal").all(sessionID) as typeof partRows
  source.close()
}
const partsOf = new Map<string, unknown[]>()
for (const p of partRows) { const list = partsOf.get(p.message_id) ?? []; list.push(JSON.parse(p.data)); partsOf.set(p.message_id, list) }
const ICM_TOOLS = new Set(["compress", "prune", "execute-management", "extract-distill"])
const modelID: string = plan.model.id
let lastUserID = "msg_a4_none"
let partSeq = 0
const pid = (messageID: string) => `prt_${messageID}_${(partSeq++).toString(36)}`
const userMessage = (id: string, created: number, text: string, extra: Record<string, unknown> = {}) => {
  lastUserID = id
  return { info: { id, sessionID, role: "user", agent: "build", model: { providerID: "anthropic", modelID }, time: { created }, ...extra },
    parts: [{ id: pid(id), sessionID, messageID: id, type: "text", text }] }
}
// Seeded rows carry no provider reading (v2 seeds none either): all-zero usage is skipped by v1's
// selectProviderReading, so the latest real response stays the reading, as in v2.
const tokens = (input: number) => ({ input, output: input > 0 ? 12 : 0, reasoning: 0, cache: { read: 0, write: 0 } })
const assistantMessage = (id: string, created: number, content: any[], input: number, finish = "tool-calls") => {
  const info = { id, sessionID, role: "assistant", parentID: lastUserID, agent: "build", mode: "build", modelID, providerID: "anthropic",
    path: { cwd: projectDir, root: projectDir }, cost: 0, time: { created, completed: created + 1 }, finish, tokens: tokens(input) }
  const parts: any[] = [{ id: pid(id), sessionID, messageID: id, type: "step-start" }]
  for (const item of content) {
    if (item.type === "text" || item.type === "reasoning") parts.push({ id: pid(id), sessionID, messageID: id, type: item.type, text: item.text })
    else if (item.type === "tool") {
      const state: any = { status: item.state.status, input: item.state.input, title: item.name, metadata: {}, time: { start: created, end: created + 1 } }
      if (state.status === "completed") state.output = (item.state.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n\n")
      parts.push({ id: pid(id), sessionID, messageID: id, type: "tool", callID: item.id, tool: item.name, state })
    }
  }
  parts.push({ id: pid(id), sessionID, messageID: id, type: "step-finish", reason: finish === "stop" ? "stop" : "tool-calls", cost: 0, tokens: info.tokens })
  return { info, parts }
}
const projectDir = env.A4_PROJECT ?? path.join(root, "project")

// ---------- the real v1 plugin and a minimal host client ----------
const clientCalls: Record<string, number> = {}
const raw: any[] = []
const client: any = new Proxy({}, {
  get(_t, area: string) {
    return new Proxy({}, { get(_u, method: string) {
      return async (args: any) => {
        const key = `${area}.${method}`
        clientCalls[key] = (clientCalls[key] ?? 0) + 1
        if (key === "session.messages") return { data: structuredClone(raw) }
        if (key === "session.get") return { data: { id: args?.path?.id ?? sessionID, title: "A4", time: { created: 0, updated: 0 } } }
        return { data: undefined }
      }
    } })
  },
})
const pluginModule = await import(pathToFileURL(path.join(root, "v1", "index.ts")).href)
const ctx = { client, directory: projectDir, worktree: projectDir, project: { id: "a4", worktree: projectDir }, serverUrl: new URL("http://127.0.0.1:1"), $: undefined }
let hooks: any = await pluginModule.default(ctx)
if (!hooks["experimental.chat.messages.transform"]) throw new Error("v1 plugin returned no transform hook (disabled config?)")

// ---------- one OpenCode v1 step: transform -> system -> params, ICM wall time per hook ----------
type Sample = { phase: string; kind: string; turn: number; step: number; rows: number; storedBytes: number; ms: Record<string, number>; bytes: number; reading: number; calls: Record<string, number>; note?: string }
const samples: Sample[] = []
const stored = new Map<string, true>()
let storedBytes = 0
const append = (message: any) => { raw.push(message); storedBytes += JSON.stringify(message).length }
let contextLimit = plan.model.setupContext ?? plan.model.context
const servingModel = () => ({ id: modelID, providerID: "anthropic", name: modelID, api: { id: modelID, npm: "@ai-sdk/anthropic", url: "" },
  limit: { context: contextLimit, output: plan.model.output }, capabilities: { temperature: true, reasoning: true, attachment: false, toolcall: true,
  input: { text: true }, output: { text: true } }, options: {}, headers: {}, cost: { input: 0, output: 0, cache: { read: 0, write: 0 } }, status: "active" })
const noticeStore = async (input: { producer: string; key: string; text: string; kind?: string }) => {
  const k = `${input.producer}\u0000${input.key}`
  if (stored.has(k)) return "existing"
  stored.set(k, true)
  // Stored during preparation k, presented from k+1: the host appends a user-role record carrying the marker.
  const id = `msg_a4n_${(raw.length).toString().padStart(7, "0")}_${stored.size}`
  const created = (raw.at(-1)?.info.time.created ?? 0) + 0.5
  const parent = lastUserID // a notice is not a turn: assistant rows keep their prompt as parent
  const message = userMessage(id, created, `<notice producer="${input.producer}">\n${input.text}\n</notice>`,
    { notice: { producer: input.producer, key: input.key, kind: input.kind ?? "event" } })
  lastUserID = parent
  append(message)
  return "stored"
}
let plantSink = 0
const step = async (assistantMessageID: string, meta: { phase: string; kind: string; turn: number; step: number }) => {
  const before = { ...clientCalls }
  const messages = structuredClone(raw) // host history copy (v1 host cost; untimed)
  const ms: Record<string, number> = {}
  const input = { sessionID, responseID: assistantMessageID, model: { providerID: "anthropic", modelID },
    notices: { requestOnly: "refuse", store: noticeStore }, presentation: { declare: () => {} }, purpose: "prompt" }
  let t = now()
  if (plant === "delay20") { const s = now(); while (now() - s < 20) plantSink++ }
  else if (plant === "scan") for (let r = 0; r < raw.length; r++) for (let i = 0; i < 512; i++) plantSink = (plantSink * 31 + r + i) | 0
  if (plant) ms.plant = now() - t
  t = now()
  await hooks["experimental.chat.messages.transform"](input, { messages })
  ms.transform = now() - t
  const system = [`You are an A4 test agent.\n${payload(20000, "host system prompt")}`]
  t = now()
  await hooks["experimental.chat.system.transform"]({ sessionID, model: servingModel() }, { system })
  ms.system = now() - t
  t = now()
  await hooks["chat.params"]({ sessionID, assistantMessageID, agent: "build", model: servingModel(), provider: { id: "anthropic", options: {} },
    message: raw.findLast((m) => m.info.role === "user" && !m.info.notice)?.info }, { temperature: undefined, topP: undefined, topK: undefined, options: {} })
  ms.params = now() - t
  ms.icm = ms.transform + ms.system + ms.params
  const bytes = JSON.stringify(messages).length + system.join("\n").length
  const calls: Record<string, number> = {}
  for (const [k, v] of Object.entries(clientCalls)) if (v !== (before[k] ?? 0)) calls[k] = v - (before[k] ?? 0)
  const sample: Sample = { ...meta, rows: raw.length, storedBytes, ms, bytes, reading: 0, calls }
  samples.push(sample)
  return { sample, messages }
}
const chatMessage = async (message: any) => {
  const t = now()
  await hooks["chat.message"]({ sessionID, agent: "build", model: { providerID: "anthropic", modelID }, messageID: message.info.id, variant: undefined },
    { message: message.info, parts: message.parts })
  return now() - t
}
// v1 labels per message, read from ICM's own rendered tags (insertMessageIdContext).
const labelsOf = (messages: any[]) => {
  const map = new Map<string, string>()
  for (const m of messages) {
    const text = JSON.stringify(m.parts)
    const found = /<icm-id>(msg\d+)<\/icm-id>/.exec(text)
    if (found) map.set(m.info.id, found[1])
  }
  return map
}
const runTool = async (name: string, args: any, messageID: string, callID: string) => {
  const t = now()
  let result: string
  try { result = String(await hooks.tool[name].execute(args, { sessionID, messageID, callID, agent: "build", abort: new AbortController().signal, metadata: () => {} })) }
  catch (error) { result = `ERROR ${error instanceof Error ? error.message : String(error)}` }
  return { result, ms: now() - t }
}

// ---------- setup replay: seeded rows appended as stored; turn rows replayed through the hooks ----------
const ledger: unknown[] = []
const failures: string[] = []
const seqToID = new Map<number, string>()
const v2Ordinals = new Map<string, number>() // Core label (msgNNNN) -> seq
const typeOfSeq = new Map(rows.map((r) => [r.seq, r.type]))
{
  const numbered = new Set(["user", "synthetic", "skill", "shell", "location-switched", "assistant", "compaction"])
  let n = 0
  for (const r of rows) { seqToID.set(r.seq, r.id); if (numbered.has(r.type)) v2Ordinals.set(`msg${String(n++).padStart(4, "0")}`, r.seq) }
}
const translate = (v2label: string, labels: Map<string, string>) => {
  const seq = v2Ordinals.get(v2label)
  const id = seq === undefined ? undefined : seqToID.get(seq)
  const v1 = id ? labels.get(id) : undefined
  if (!v1) failures.push(`no v1 label for ${v2label} (seq ${seq}, id ${id})`)
  return v1 ?? v2label
}
const translateArgs = (name: string, input: any, labels: Map<string, string>) => {
  if (name === "compress") {
    // A preserved v2-only row (an ICM 3.x stored notice) has no v1 counterpart; v1 keeps its own notices.
    const v2only = (l: string) => { const seq = v2Ordinals.get(l); const type = seq === undefined ? undefined : typeOfSeq.get(seq); return type !== undefined && type !== "user" && type !== "assistant" }
    const preserve = (input.preserve ?? []).filter((l: string) => !v2only(l)).map((l: string) => translate(l, labels))
    return { ...input, content: { ...input.content, startId: translate(input.content.startId, labels), endId: translate(input.content.endId, labels) },
      ...(preserve.length ? { preserve } : {}) }
  }
  if (name === "prune") return { ...input, ids: input.ids.map((ref: string) => { const [l, suffix] = ref.split("-"); return `${translate(l, labels)}-${suffix}` }) }
  return input
}
const wallStart = now()
let lastLabels = new Map<string, string>()
let setupTurn = 0
if (stage === "measure") {
  const lines = readFileSync(stateFile, "utf8").split("\n").filter(Boolean)
  const head = JSON.parse(lines[0])
  for (const l of lines.slice(1)) raw.push(JSON.parse(l))
  storedBytes = head.storedBytes; lastUserID = head.lastUserID; partSeq = head.partSeq
  for (const k of head.stored) stored.set(k, true)
  lastLabels = new Map(head.lastLabels)
  log(`v1 measure stage loaded ${raw.length} rows ${(storedBytes / 1048576).toFixed(1)} MB from ${stateFile}`)
}
for (const r of rows) {
  const data = JSON.parse(r.data)
  if (r.type === "user") {
    const message = userMessage(r.id, r.time_created, data.text ?? "")
    if (r.id.startsWith("msg_a4_")) { append(message); continue }
    await chatMessage(message)
    append(message)
    setupTurn++
    continue
  }
  if (r.type !== "assistant") continue // ICM 3.x stored notices and host system rows are v2-only
  const content = (data.content && data.content.length ? data.content : partsOf.get(r.id) ?? []) as any[]
  const input = data.tokens?.input ?? 0
  if (r.id.startsWith("msg_a4_")) { append(assistantMessage(r.id, r.time_created, content, input)); continue }
  const { messages, sample } = await step(r.id, { phase: "setup", kind: sp.kind, turn: setupTurn, step: 0 })
  lastLabels = labelsOf(messages)
  const icmTools = content.filter((c) => c.type === "tool" && ICM_TOOLS.has(c.name))
  const converted = content.map((c) => (c.type === "tool" && ICM_TOOLS.has(c.name) ? { ...c, state: { status: "running", input: c.state.input } } : c))
  const message = assistantMessage(r.id, r.time_created, converted, input, data.finish ?? "stop")
  append(message)
  for (const tool of icmTools) {
    const args = translateArgs(tool.name, tool.state.input, lastLabels)
    const { result, ms } = await runTool(tool.name, args, r.id, tool.id)
    const part = message.parts.find((p: any) => p.callID === tool.id)
    part.state = { status: "completed", input: args, output: result, title: tool.name, metadata: {}, time: { start: r.time_created, end: r.time_created + 1 } }
    sample.ms[`tool.${tool.name}`] = ms
    ledger.push({ turn: setupTurn, tool: tool.name, ms, result: result.slice(0, 240), labels: lastLabels.size })
    if (/ERROR|Invalid|refus|cannot|not in/i.test(result)) failures.push(`${tool.name}: ${result.slice(0, 300)}`)
  }
}
log(`v1 setup replay ${sessionID}: rows=${raw.length} storedMB=${(storedBytes / 1048576).toFixed(1)} tools=${ledger.length} failures=${failures.length} ${Math.round(now() - wallStart)}ms`)

if (stage === "replay") {
  const head = { storedBytes, lastUserID, partSeq, stored: [...stored.keys()], lastLabels: [...lastLabels] }
  writeFileSync(stateFile, JSON.stringify(head) + "\n")
  for (const m of raw) appendFileSync(stateFile, JSON.stringify(m) + "\n")
  const file = path.join(root, `result-${label}-v1replay-${runID}.json`)
  writeFileSync(file, JSON.stringify({ schema: 1, label, runID, stage, rows: raw.length, storedMB: storedBytes / 1048576, wallMs: now() - wallStart,
    failures, ledger, clientCalls, setupSamples: samples.map((s) => ({ rows: s.rows, storedBytes: s.storedBytes, ms: s.ms, bytes: s.bytes })) }, null, 1))
  if (env.A4V1_FLUSH_MS) await Bun.sleep(Number(env.A4V1_FLUSH_MS))
  console.log(`A4V1_RESULT ${file} replay rows=${raw.length} failures=${failures.length}`)
  process.exit(0)
}
// ---------- restart (a new plugin instance; module caches stay warm), then the measured script ----------
contextLimit = plan.model.context
if (stage === "all" && env.A4V1_RESTART !== "0") hooks = await pluginModule.default(ctx)
const turns = sp.turns ?? 3
let created = (raw.at(-1)?.info.time.created ?? 0) + 1000
let counter = 0
const turnRows = () => raw.filter((m) => m.info.role === "assistant")
for (let t = 0; t < turns; t++) {
  let tag = "ordinary"
  let mode: "bytes" | "near" | "high" = "bytes"
  const script: Array<() => { tools: any[] }> = []
  const live = sp.withhold ? sp.liveTurns ?? 0 : 0
  const firstWithhold = turns - (sp.manage ? 3 : 2) - live
  if (sp.phaseTurns && t >= firstWithhold - sp.phaseTurns && t < firstWithhold) { tag = "phase"; mode = "high" }
  if (sp.withhold && t >= firstWithhold && t < firstWithhold + 2) {
    tag = "withhold"
    if (t === firstWithhold) { mode = "near"; script.push(() => ({ tools: [{ name: "a4read", kb: sp.withhold }] })) }
  }
  if (live && t >= firstWithhold + 2 && t < firstWithhold + 2 + live) tag = "postlive"
  if (sp.manage && t === turns - 1) {
    tag = "manage"; mode = "high"
    script.push(() => ({ tools: [{ name: "a4read", kb: sp.toolKB ?? 8 }] }))
    script.push(() => {
      const target = turnRows().slice(-60, -40)
      return { tools: [{ name: "compress", args: { topic: "A4 measured management", content: {
        startId: lastLabels.get(target[0].info.id), endId: lastLabels.get(target.at(-1).info.id), summary: `A4 measured: ${payload(800, "findings")}` } } }] }
    })
    script.push(() => ({ tools: [{ name: "execute-management", args: {} }] }))
    script.push(() => ({ tools: [] }))
  }
  const user = userMessage(`msg_a4v1_u${String(t).padStart(4, "0")}`, created++, payload(900, `A4 turn ${t} for ${sessionID}`))
  const chatMs = await chatMessage(user)
  append(user)
  for (let s = 0; ; s++) {
    const id = `msg_a4v1_a${String(counter++).padStart(6, "0")}`
    const { messages, sample } = await step(id, { phase: "measure", kind: `${sp.kind}:${tag}`, turn: t, step: s })
    if (s === 0) sample.ms.chatMessage = chatMs
    lastLabels = labelsOf(messages)
    const reading = mode === "high" ? Math.round(contextLimit * 0.92) : mode === "near" ? Math.round(contextLimit * 0.75) : Math.round(sample.bytes / 4)
    sample.reading = reading
    const scripted = script.shift()
    const planned = scripted ? scripted().tools : s < 2 ? [{ name: "a4read", kb: sp.toolKB ?? 8 }] : []
    const content: any[] = [{ type: "text", text: `scripted step ${s}` }]
    const pending: { name: string; args: any; callID: string }[] = []
    for (const [i, tool] of planned.entries()) {
      const callID = `toolu_a4v${counter}_${i}`
      if (tool.name === "a4read") content.push({ type: "tool", id: callID, name: "a4read", state: { status: "completed", input: { kb: tool.kb },
        content: [{ type: "text", text: payload(Math.round(tool.kb * 1024), "scripted tool result") }] } })
      else { content.push({ type: "tool", id: callID, name: tool.name, state: { status: "running", input: tool.args } }); pending.push({ name: tool.name, args: tool.args, callID }) }
    }
    const message = assistantMessage(id, created++, content, reading, planned.length ? "tool-calls" : "stop")
    append(message)
    for (const p of pending) {
      const { result, ms } = await runTool(p.name, p.args, id, p.callID)
      const part = message.parts.find((x: any) => x.callID === p.callID)
      part.state = { status: "completed", input: p.args, output: result, title: p.name, metadata: {}, time: { start: created, end: created + 1 } }
      sample.ms[`tool.${p.name}`] = ms
      sample.note = `${p.name}: ${result.slice(0, 200)}`
      if (/ERROR|Invalid|refus|cannot|not in/i.test(result)) failures.push(`measure ${p.name}: ${result.slice(0, 300)}`)
    }
    if (!planned.length) break
  }
  log(`v1 turn ${t} ${tag} samples=${samples.length}`)
}
const measured = samples.filter((s) => s.phase === "measure")
const out = {
  schema: 1, label, runID, plan: env.A4_PLAN, source: env.A4V1_SOURCE, bun: Bun.version, plant: plant ?? null, rows: raw.length,
  storedMB: storedBytes / 1048576, wallMs: now() - wallStart, failures, ledger, clientCalls,
  summary: Object.fromEntries(["transform", "system", "params", "icm"].map((k) => [k, {
    warm: stats(measured.filter((s) => s.kind.endsWith(":ordinary") && !(s.turn === 0 && s.step === 0)).map((s) => s.ms[k])),
    all: stats(measured.map((s) => s.ms[k])) }])),
  memory: process.memoryUsage(),
  samples,
}
const file = path.join(root, `result-${label}-v1-${runID}.json`)
writeFileSync(file, JSON.stringify(out, null, 1))
// v1's serialized logger and snapshot writes trail the hooks; let them drain before exit when asked.
if (env.A4V1_FLUSH_MS) await Bun.sleep(Number(env.A4V1_FLUSH_MS))
console.log(`A4V1_RESULT ${file} samples=${samples.length} failures=${failures.length}`)
process.exit(0)
