// Author: Partner-Opus (ses_e4fcdacdcffeop9nbUETrGha9P) 2026-11-08T20:04-06:00
// Edited by: Partner-Opus 2026-11-08T21:30-06:00 — review F-1/F-2: provider counts in the selected currency, a
// markup-heavy start copy, figure assertions; a controlled date change through Effect's Clock, exact start and date lines.
// M3b native walk: CP-ctx-080 I10 (refresh through ICM's execute-management on a real host), I6 as re-scoped
// for the port (numbering and pricing follow Core's retirement), I9 as re-scoped (the refresh writes no ICM
// state), and I11/I12 on the real request. Derived from the A4 harness (testing/icm3-a4/core/a4-icm.test.ts):
// Core's real runner, native Anthropic protocol fixture, loopback fake HTTP, the REAL ICM packet activated as a
// Promise plugin, ICM's tools driven by scripted model tool calls. No credentials, no network, synthetic text only.
// Test-only; never merge into product.
//
// Arms (M3B_ARM): seam  — the host's own refreshInstructions; twin sessions A (refreshInstructions: true) and
//                         B (no argument) run the same script.
//                 absent — the same host with session.refreshInstructions hidden from ICM's context.
import { expect, test } from "bun:test"
import { Database as NativeDatabase } from "bun:sqlite"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Clock, Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { Plugin } from "@opencode/core/plugin"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { ToolOutput } from "@opencode/core/tool-output"
import { Global } from "@opencode/util/global"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { makePluginRunnerTestLayer } from "../../../plugin/fixture"
import { location } from "../../../fixture/location"
import { model, outputs } from "../../../fixture/cache-hold"
import { sseEvents } from "../../../../../ai/test/lib/sse"

const env = process.env
const root = env.M3B_ROOT
const enabled = root !== undefined
const arm = env.M3B_ARM ?? "seam"
const stringify = JSON.stringify
const CONTEXT = 1_000_000
const KEY = "deploy-target"
const VALUES = ["M3B-ALPHA-VALUE", "M3B-BETA-VALUE", "M3B-GAMMA-VALUE"] as const
// I13: a markup-heavy instruction value; each update changes only its marker, so the start copy is the heavy part.
const markup = (marker: string) => ["<deployment>",
  ...Array.from({ length: 30 }, (_, n) => `  <rule id="r${n}" scope="project" priority="${n % 3}"><![CDATA[keep {"path":"lib/${n}.ts","mode":"strict"} & <escape/>]]></rule>`),
  `  <target>${marker}</target>`, "</deployment>"].join("\n")
const DAY = 86_400_000
const UPDATE = "changed and supersedes the previous value"
// CP-ctx-080 I-4b and the start of I-4a, exactly as ICM ships them.
const I4B = "consider `refreshInstructions` on `execute-management`"
const I4A = "Optional. Consider true when instruction updates have accumulated in your context."

type Request = { session: string; twin: string; turn: number; step: number; bytes: number; body: any; usage: number; counted: number; figure?: number }
type Twin = { name: "A" | "B"; refresh: boolean; id?: Session.ID; script: Array<(body: any) => { name: string; input: unknown }[]>
  turn: number; step: number; high: boolean; snapshots: Record<string, unknown> }

const payload = (bytes: number, label: string) => {
  let text = `${label}. `
  while (text.length < bytes) text += "Synthetic walk text with no real data, repeated to the requested size. "
  return text.slice(0, bytes)
}
const sse = (input: { tools: { name: string; input: unknown }[]; usage: number; id: string }) => {
  const events: unknown[] = [
    { type: "message_start", message: { id: `msg_m3b_${input.id}`, role: "assistant", type: "message", model: "claude-opus-5-5", content: [],
      usage: { input_tokens: Math.max(1, Math.round(input.usage)), output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `scripted ${input.id}` } },
    { type: "content_block_stop", index: 0 },
  ]
  input.tools.forEach((tool, n) => {
    const index = n + 1
    // Deterministic IDs: ICM's output ref is the message label plus the six characters after "toolu_".
    events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_${input.id}k${index}`, name: tool.name, input: {} } })
    events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: stringify(tool.input) } })
    events.push({ type: "content_block_stop", index })
  })
  events.push({ type: "message_delta", delta: { stop_reason: input.tools.length ? "tool_use" : "end_turn" }, usage: { output_tokens: 12 } })
  events.push({ type: "message_stop" })
  return sseEvents(...(events as Parameters<typeof sseEvents>))
}
const systemText = (body: any) => (Array.isArray(body.system) ? body.system.map((b: any) => b.text ?? "").join("\n") : String(body.system ?? ""))
const messagesText = (body: any) => stringify(body.messages)
const labels = (body: any) => [...messagesText(body).matchAll(/<icm-id>(msg\d+)<\/icm-id>/g)].map((m) => m[1])
const count = (text: string, needle: string) => text.split(needle).length - 1
const execTool = (body: any) => (body.tools ?? []).find((t: any) => t.name === "execute-management")
const describedPaths = (node: any, path = "$", out: string[] = []): string[] => {
  if (!node || typeof node !== "object") return out
  if (path !== "$" && typeof node.description === "string") out.push(path)
  for (const [key, value] of Object.entries(node.properties ?? {})) describedPaths(value, `${path}.${key}`, out)
  if (node.items) describedPaths(node.items, `${path}[]`, out)
  return out
}

test.skipIf(!enabled)("ICM 3.x M3b native refresh walk (opt-in)", async () => {
  if (!root || !/^C:\\ai-work\\testing\\_test-runs\\icm3-a4-main\\m3b$/i.test(root)) throw new Error("Unsafe M3B_ROOT")
  const marker = JSON.parse(readFileSync(path.join(root, "..", "test-root-owner.json"), "utf8"))
  expect(marker.owner_session).toBe("ses_e4fcdacdcffeop9nbUETrGha9P")
  const filename = path.join(root, `${arm}.db`)
  const originalFetch = globalThis.fetch
  globalThis.fetch = Object.assign(() => Promise.reject(new Error("M3b forbids network")), { preconnect: originalFetch.preconnect }) as typeof fetch

  const twins: Twin[] = arm === "seam"
    ? [{ name: "A", refresh: true, script: [], turn: 0, step: 0, high: false, snapshots: {} },
       { name: "B", refresh: false, script: [], turn: 0, step: 0, high: false, snapshots: {} }]
    : [{ name: "A", refresh: true, script: [], turn: 0, step: 0, high: false, snapshots: {} }]
  const byID = new Map<string, Twin>()
  const requests: Request[] = []
  const side: string[] = []
  const figures: { session: string; figure: unknown; turn?: number; step?: number }[] = []
  // I13's independent amount: the provider reports each request's input as the selected Claude profile counts the
  // whole serialized request, loaded from the packet's own export rather than through ICM's projection.
  const packetModule = await import(pathToFileURL(path.join(env.M3B_PACKET!, "server.js")).href)
  const currency = await packetModule.loadClaudeUtokV5OpusCounter() as { profileId: string; count(text: string): number }
  // F-2: Core's date source reads Effect's Clock; this clock moves a day forward before turn 2, so a date row exists
  // before the refresh. Timers and monotonic time stay real.
  const real = Clock.Clock.defaultValue()
  let shift = 0
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe() + shift,
    currentTimeMillis: Effect.sync(() => real.currentTimeMillisUnsafe() + shift),
    currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe() + BigInt(shift) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => real.currentTimeNanosUnsafe() + BigInt(shift) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: real.monotonicTimeNanos,
    sleep: (duration) => real.sleep(duration),
  }
  const D0 = new Date(real.currentTimeMillisUnsafe()).toDateString(), D1 = new Date(real.currentTimeMillisUnsafe() + DAY).toDateString()
  const atRefresh: ReturnType<typeof snapshotState>[] = []
  let native: NativeDatabase | undefined
  const native2 = () => native ?? (native = new NativeDatabase(filename))

  const selected = { ...model("api", "claude-opus-5-5"), limit: { context: CONTEXT, output: 64000 }, notices: { default: "refuse" as const } }
  selected.model = selected.model.route.with({ endpoint: { baseURL: "http://127.0.0.1:1/m3b/" } }).model({ provider: "anthropic", id: "claude-opus-5-5" })

  const http = Layer.succeed(HttpClient.HttpClient, HttpClient.make((request) => Effect.gen(function* () {
    const id = request.headers["x-opencode-session-id"]
    const twin = byID.get(id)
    if (request.body._tag !== "Uint8Array") return yield* Effect.die(new Error(`Unserialized ${request.body._tag}`))
    const bytes = request.body.body.byteLength
    const body = JSON.parse(new TextDecoder().decode(request.body.body))
    // Side requests (session titles) carry no ICM tools; answer and record.
    if (!twin || !execTool(body)) {
      side.push(`${id}:${bytes}`)
      return HttpClientResponse.fromWeb(request, new Response(sse({ tools: [], usage: 10, id: `side${side.length}` }), { headers: { "content-type": "text/event-stream" } }))
    }
    const counted = currency.count(new TextDecoder().decode(request.body.body))
    const usage = twin.high ? Math.round(CONTEXT * 0.92) : counted
    const record: Request = { session: id, twin: twin.name, turn: twin.turn, step: twin.step, bytes, body, usage, counted }
    requests.push(record)
    // I9: ICM's own durable state when the request after execute-management reaches the provider.
    if (native && twin.turn === 3 && twin.step === 3) twin.snapshots.afterExecute = snapshotState(native, id)
    const scripted = twin.script.shift()
    const tools = scripted ? scripted(body) : []
    const reply = sse({ tools, usage, id: `${twin.name.toLowerCase()}t${twin.turn}s${twin.step}` })
    twin.step++
    return HttpClientResponse.fromWeb(request, new Response(reply, { headers: { "content-type": "text/event-stream" } }))
  })))

  const xdg = path.join(root, `xdg-${arm}`)
  const global = Global.layerWith({ data: path.join(xdg, "data"), cache: path.join(xdg, "cache"), config: path.join(xdg, "config"),
    state: path.join(xdg, "state"), tmp: path.join(xdg, "tmp"), systemTmp: path.join(xdg, "tmp"), bin: path.join(xdg, "cache", "bin"),
    log: path.join(xdg, "data", "log"), repos: path.join(xdg, "data", "repos") })
  const ref = Location.Ref.make({ directory: AbsolutePath.make(path.join(root, "project")) })
  const graph = makePluginRunnerTestLayer([
    Global.node.replace(global), Location.node.replace(Layer.succeed(Location.Service, location(ref))),
    Database.node.replace(Database.configured({ path: filename })),
    LayerNodePlatform.httpClient.replace(http), Snapshot.node.replace(Snapshot.noopLayer),
    ToolOutput.node.replace(outputs),
    SessionRunnerModel.node.replace(Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(selected) })),
  ])
  const out: Record<string, unknown> = { schema: "icm3-m3b-walk-v1", arm, bun: Bun.version }
  try {
    await Effect.gen(function* () {
      const sessions = yield* Session.Service
      const owners = yield* ContextOwners.Service
      const plugins = yield* Plugin.Service
      const runner = yield* SessionRunner.Service
      const entries = yield* InstructionEntry.Service
      yield* (yield* SessionCompaction.Service).transform((editor) => editor.configure({ auto: false, buffer: 20000 }))
      yield* (yield* Agent.Service).transform((editor) => editor.update(Agent.defaultID, (agent) => { agent.mode = "primary"; agent.steps = 16 }))
      yield* (yield* Tool.Service).transform((editor) => editor.add({ name: "walkread", description: "model-free scripted read",
        options: { codemode: false }, input: Schema.Struct({ kb: Schema.optional(Schema.Number) }),
        execute: (input: { kb?: number }) => Effect.sync(() => ({ content: [{ type: "text" as const, text: payload(Math.round((input.kb ?? 4) * 1024), "scripted tool result") }] })) }))

      // The real ICM packet. The absent arm hides only session.refreshInstructions from ICM's context.
      const mod = yield* Effect.promise(() => import(pathToFileURL(path.join(env.M3B_PACKET!, "server.js")).href))
      const icm = mod.default as { id: string; setup(ctx: unknown): unknown }
      const hide = (ctx: Record<string, unknown>) => new Proxy(ctx, { get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver)
        if (key === "session" && arm === "absent") return new Proxy(value as object, { get: (s, k, r) => (k === "refreshInstructions" ? undefined : Reflect.get(s, k, r)) })
        // I9: ICM's durable state at the moment it calls the host's refresh (after its own commit).
        if (key === "session") return new Proxy(value as object, { get: (s, k, r) => k !== "refreshInstructions" ? Reflect.get(s, k, r)
          : async (input: { sessionID: string }) => { atRefresh.push(snapshotState(native2(), input.sessionID))
            // Calibration control (M3B_PLANT=lying-seam): report success without refreshing; the walk must fail.
            if (env.M3B_PLANT === "lying-seam") return { status: "refreshed", retired: 1 }
            return (Reflect.get(s, k, r) as Function).call(s, input) } })
        // Record ICM's projected figure per request (I6 pricing), without changing it.
        if (key === "context" && value && typeof value === "object") return new Proxy(value as object, { get: (c, k, r) => k !== "register" ? Reflect.get(c, k, r)
          : (input: { hooks?: Record<string, Function> }) => (Reflect.get(c, k, r) as Function).call(c, { ...input, hooks: { ...input.hooks,
            project: async (...args: unknown[]) => { const result = await input.hooks!.project!(...args)
              const session = (args[0] as { sessionID?: string })?.sessionID ?? "?", twin = byID.get(session)
              figures.push({ session, figure: (result as { figure?: unknown })?.figure, turn: twin?.turn, step: twin?.step }); return result } } }) })
        return value
      } })
      const definition = PluginPromise.fromPromise({ ...icm, setup: (ctx: unknown) => icm.setup(hide(ctx as Record<string, unknown>)) } as never)
      yield* plugins.activate([{ id: definition.id, revision: `m3b-${arm}`, effect: definition.effect }])
      if (!owners.registered()) throw new Error(`owner not registered: ${stringify(yield* plugins.list())}`)

      native = new NativeDatabase(filename)
      native.run("PRAGMA busy_timeout=5000")
      for (const twin of twins) {
        const created = yield* sessions.create({ title: `M3b ${arm} ${twin.name}`, location: ref })
        twin.id = created.id
        byID.set(created.id, twin)
      }
      const drive = (twin: Twin, text: string) => Effect.gen(function* () {
        twin.turn++
        twin.step = 0
        yield* sessions.prompt({ sessionID: twin.id!, text, resume: false })
        yield* runner.drain({ sessionID: twin.id!, force: false })
      })
      const put = (twin: Twin, value: string) => entries.put({ sessionID: twin.id!, key: InstructionEntry.Key.make(KEY), value })
      // Dense label ordinals as Core's ContextOrdinals; the walkread output ref of a turn-1 step.
      const numbered = new Set(["user", "synthetic", "skill", "shell", "location-switched", "assistant", "compaction"])
      const refOf = (twin: Twin, step: number) => {
        const rows = native!.query("SELECT id, seq, type, data FROM session_message WHERE session_id=? ORDER BY seq").all(twin.id!) as { id: string; seq: number; type: string; data: string }[]
        const call = `toolu_${twin.name.toLowerCase()}t1s${step}k1`
        let ordinal = 0, label: string | undefined
        for (const row of rows) {
          if (!numbered.has(row.type)) continue
          if (row.type === "assistant" && row.data.includes(call)) label = `msg${String(ordinal).padStart(4, "0")}`
          ordinal++
        }
        if (!label) {
          const parts = native!.query("SELECT message_id FROM session_part WHERE session_id=? AND call_id=?").all(twin.id!, call) as { message_id: string }[]
          let n = 0
          for (const row of rows) { if (!numbered.has(row.type)) continue; if (row.id === parts[0]?.message_id) label = `msg${String(n).padStart(4, "0")}`; n++ }
        }
        if (!label) throw new Error(`no label for ${call}`)
        return `${label}-${call.slice(6, 12)}`
      }

      for (const twin of twins) {
        shift = 0
        // Turn 1: baseline alpha; five scripted reads, then end.
        yield* put(twin, markup(VALUES[0]))
        for (let n = 0; n < 5; n++) twin.script.push(() => [{ name: "walkread", input: { kb: 4 } }])
        twin.script.push(() => [])
        yield* drive(twin, payload(600, "M3b turn 1"))
        // Turn 2: a day later, beta arrives as one instruction update row, beside Core's own date row.
        // Calibration control (M3B_PLANT=no-date-change): without the next day, no date row exists; the walk must fail.
        shift = env.M3B_PLANT === "no-date-change" ? 0 : DAY
        yield* put(twin, markup(VALUES[1]))
        twin.script.push(() => [])
        yield* drive(twin, payload(400, "M3b turn 2"))
        // Turn 3: a high reading opens the capacity phase; prune two turn-1 reads; execute; then the next request.
        // Only the first response reports the high reading, which opens the phase. From the prune response on the
        // provider counts each request, so the readings and the held post-management count that price the request
        // after the refresh are real pre-refresh amounts in the selected currency (I13).
        twin.high = true
        twin.script.push(() => { twin.high = false; return [{ name: "walkread", input: { kb: 1 } }] })
        twin.script.push(() => [{ name: "prune", input: { ids: [refOf(twin, 0), refOf(twin, 1)] } }])
        // B asks for no refresh with the same argument, so both calls have the same size.
        twin.script.push(() => [{ name: "execute-management", input: { refreshInstructions: twin.refresh } }])
        twin.script.push(() => [])
        yield* drive(twin, payload(400, "M3b turn 3"))
        // Turn 4: gamma arrives after the refresh.
        yield* put(twin, markup(VALUES[2]))
        twin.script.push(() => [])
        yield* drive(twin, payload(400, "M3b turn 4"))
      }
      // ICM's management tool results, by twin.
      for (const twin of twins) {
        const rows = (yield* sessions.context(twin.id!)) as unknown as { content?: { type: string; name?: string; state?: Record<string, unknown> }[] }[]
        const results: string[] = []
        for (const m of rows) for (const c of m.content ?? [])
          if (c.type === "tool" && ["prune", "execute-management"].includes(c.name ?? ""))
            results.push(`${c.name}:${String(c.state?.status)}:${stringify(c.state?.content ?? c.state?.error ?? "").slice(0, 600)}`)
        twin.snapshots.results = results
        twin.snapshots.final = snapshotState(native!, twin.id!)
      }
    }).pipe(Effect.scoped, Effect.provide(graph), Effect.provideService(Clock.Clock, clock), Effect.runPromise)
  } finally {
    globalThis.fetch = originalFetch
  }

  // ---------- observations ----------
  const at = (twin: string, turn: number, step: number) => requests.find((r) => r.twin === twin && r.turn === turn && r.step === step)
  const figureOf = (r: Request | undefined) => r && figures.find((f) => f.session === r.session && f.turn === r.turn && f.step === r.step)?.figure as number | undefined
  const view = (r: Request | undefined) => r && ({
    turn: r.turn, step: r.step, bytes: r.bytes, usage: r.usage, counted: r.counted, figure: figureOf(r),
    system: { alpha: systemText(r.body).includes(VALUES[0]), beta: systemText(r.body).includes(VALUES[1]), gamma: systemText(r.body).includes(VALUES[2]),
      i4b: systemText(r.body).includes(I4B),
      // F-2: the exact start line(s) and date rows the request carries.
      started: [...systemText(r.body).matchAll(/Session started: ([^\n"\\<]+)/g)].map((m) => m[1].trim()) },
    dateRows: [...messagesText(r.body).matchAll(/Date is now: ([A-Z][a-z]{2} [A-Z][a-z]{2} \d{2} \d{4})/g)].map((m) => m[1]),
    updates: count(messagesText(r.body), UPDATE),
    updateValues: VALUES.filter((v) => messagesText(r.body).includes(v)),
    labels: labels(r.body),
    execArgs: Object.keys(execTool(r.body)?.input_schema?.properties ?? {}),
    execRefreshDescription: execTool(r.body)?.input_schema?.properties?.refreshInstructions?.description ?? null,
    // Argument descriptions per ICM tool, as the model receives them (lib/host/v2/tools.ts toolInput).
    described: Object.fromEntries((r.body.tools ?? []).filter((t: any) => ["execute-management", "compress", "prune", "extract-distill"].includes(t.name))
      .map((t: any) => [t.name, describedPaths(t.input_schema)])),
  })
  const walk: Record<string, unknown> = {}
  for (const twin of twins) {
    walk[twin.name] = {
      refresh: twin.refresh,
      requests: requests.filter((r) => r.twin === twin.name).map(view),
      results: twin.snapshots.results,
      afterExecute: twin.snapshots.afterExecute,
      final: twin.snapshots.final,
      figures: figures.filter((f) => f.session === twin.id).map((f) => ({ turn: f.turn, step: f.step, figure: f.figure })),
    }
  }
  out.walk = walk
  out.dates = { D0, D1 }
  out.currency = currency.profileId
  out.sideRequests = side.length
  writeFileSync(path.join(root, `result-${arm}.json`), stringify(out, null, 2))

  const A = (turn: number, step: number) => view(at("A", turn, step))!
  // Every ICM tool argument reaches the model with its description (both arms).
  expect(Object.fromEntries(Object.entries(A(1, 0).described).map(([name, paths]) => [name, (paths as string[]).length]))).toEqual({
    compress: 6, prune: 1, "extract-distill": 6, "execute-management": arm === "seam" ? 2 : 1 })
  // Turn 2 carries beta as exactly one update row, before any refresh (both arms).
  expect(A(2, 0).updates).toBe(1)
  expect(A(2, 0).system.alpha).toBe(true)
  if (arm === "seam") {
    const B = (turn: number, step: number) => view(at("B", turn, step))!
    // I11 on the real request: the argument and the compact sentence are offered.
    expect(A(1, 0).execArgs).toContain("refreshInstructions")
    expect(A(1, 0).execRefreshDescription).toStartWith(I4A)
    expect(A(1, 0).system.i4b).toBe(true)
    // Execute reported the refresh in its result (I-5), and twin B made no refresh.
    expect((walk.A as any).results.some((r: string) => r.startsWith("execute-management:completed") && r.includes("OpenCode refreshed its instruction sources"))).toBe(true)
    expect((walk.B as any).results.some((r: string) => r.includes("instruction sources"))).toBe(false)
    // I10: the request after the refresh starts with the current values; the retired update is gone.
    expect(A(3, 3).system.beta).toBe(true)
    expect(A(3, 3).system.alpha).toBe(false)
    expect(A(3, 3).updates).toBe(0)
    expect(B(3, 3).system.alpha).toBe(true)
    expect(B(3, 3).updates).toBe(1)
    // I10: the next change appears once, after the refreshed start.
    expect(A(4, 0).updates).toBe(1)
    expect(A(4, 0).updateValues).toEqual([VALUES[2]])
    expect(A(4, 0).system.beta).toBe(true)
    expect(B(4, 0).updates).toBe(2)
    // I10's date clauses (review F-2): Core's date row for the next day exists before the refresh; afterwards the
    // start line is still the conversation's real start, and that date row is still sent, once, in both twins.
    expect(D1).not.toBe(D0)
    expect(A(1, 0).system.started).toEqual([D0])
    expect(A(1, 0).dateRows).toEqual([])
    for (const v of [A(2, 0), A(3, 2), A(3, 3), A(4, 0), B(3, 3), B(4, 0)]) {
      expect(v.system.started).toEqual([D0])
      expect(v.dateRows).toEqual([D1])
    }
    // I13 (review F-1): the provider's figure for each request is the selected profile's count of the whole
    // serialized request, the profile ICM selects for this route. The request after the refresh is priced from the
    // pre-refresh reading, so ICM's figure must not fall below what was sent and the refresh must earn no credit.
    expect(currency.profileId).toBe("claudeUtokV5Opus")
    const line = currency.count("OpenCode refreshed its instruction sources; your next request carries the current copy.")
    const shrink = B(3, 3).counted - A(3, 3).counted
    // The assembled request shrank: the retired update row (a markup-heavy value) left it; the start copy gained a marker.
    expect(shrink).toBeGreaterThan(currency.count(markup(VALUES[1])) / 2)
    // The twins' requests differ before the refresh only by their scripted call IDs ("a" against "b"), which
    // tokenize differently: measured on the identical execute request, that is the comparison's noise.
    const noise = Math.abs(A(3, 2).counted - B(3, 2).counted)
    expect(noise).toBeLessThan(shrink / 20)
    // No credit: A's figure is B's plus A's own result line, within the noise. A credit for the retired row would
    // lower it by about the shrink, twenty times the noise.
    expect(A(3, 3).figure! - B(3, 3).figure!).toBeGreaterThanOrEqual(-noise)
    expect(A(3, 3).figure! - B(3, 3).figure!).toBeLessThanOrEqual(line + noise)
    // Never below the request as assembled, in its currency.
    expect(A(3, 3).figure!).toBeGreaterThanOrEqual(A(3, 3).counted)
    // The next reading prices the refreshed request: A's figure then falls by the shrink.
    expect(Math.abs((B(4, 0).figure! - A(4, 0).figure!) - shrink)).toBeLessThanOrEqual(2)
    // I6: numbering is unchanged across the refresh (the retired row was never numbered), and pricing follows
    // the smaller request through the next reading rather than an optimistic credit.
    expect(A(3, 3).labels.slice(0, A(3, 2).labels.length)).toEqual(A(3, 2).labels)
    expect(A(3, 3).labels).toEqual(B(3, 3).labels)
    expect(A(3, 3).bytes).toBeLessThan(B(3, 3).bytes)
    expect(A(4, 0).bytes).toBeLessThan(B(4, 0).bytes)
    // I9: the refresh writes no ICM state. When the next request reaches the provider the twins hold the same
    // commits and state; the context revision is the session's event sequence, which the refresh event itself
    // advanced by one in A, and that event is the only one A has beyond B.
    const a = (walk.A as any).afterExecute, b = (walk.B as any).afterExecute
    expect(a.session.revision).toBe(b.session.revision + 1)
    expect(a.commits.length).toBe(b.commits.length)
    // The accumulation anchor is the count at A's and B's own execute commits, which include each call's own input
    // ({"refreshInstructions":true} against false) and each twin's own pre-refresh reading: compared within that
    // reading's difference and a few tokens, and exactly unchanged by A's refresh.
    const anchor = (s: any) => s.session.state.accumulationAnchor as number
    expect(Math.abs(anchor(a) - anchor(b))).toBeLessThanOrEqual(Math.abs(A(3, 2).counted - B(3, 2).counted) + 8)
    const unanchored = (s: any) => normalize({ ...s, session: { ...s.session, state: { ...s.session.state, accumulationAnchor: 0 } } }, twins)
    expect(unanchored(a)).toEqual(unanchored(b))
    expect(atRefresh).toHaveLength(1)
    expect(anchor(atRefresh[0])).toBe(anchor(a))
    expect(atRefresh[0].session!.state.compactionProcessedSeq).toBe(null)
    expect(a.session.state.compactionProcessedSeq).toBe(null)

    // The host's own record of the refresh (this layer does not persist the event body): A's instruction epoch
    // starts at the refresh event's sequence, its one earlier update row carries that mark, and A's session has
    // exactly one more event than B's. B's epoch is its initial one and nothing is marked.
    const host = (id: string) => ({
      epoch: (native2().query("SELECT epoch_start FROM instruction_state WHERE session_id=?").get(id) as { epoch_start: number }).epoch_start,
      marks: (native2().query("SELECT json_extract(data,'$.metadata.instructionsRebaselined.seq') seq FROM session_message WHERE session_id=? AND type='system' AND json_extract(data,'$.metadata.instructionsRebaselined') IS NOT NULL").all(id) as { seq: number }[]).map((m) => m.seq),
      events: (native2().query("SELECT seq FROM event_sequence WHERE aggregate_id=?").get(id) as { seq: number }).seq,
    })
    const hostA = host(twins[0].id!), hostB = host(twins[1].id!)
    out.host = { A: hostA, B: hostB }
    expect(hostA.marks).toEqual([hostA.epoch])
    expect(hostB.marks).toEqual([])
    expect(hostA.epoch).toBeGreaterThan(hostB.epoch)
    expect(hostA.events).toBe(hostB.events + 1)
    writeFileSync(path.join(root, `result-${arm}.json`), stringify(out, null, 2))
  } else {
    // I4/I11/I12 on the real request without the seam: no argument, no sentence, no refresh line.
    expect(A(1, 0).execArgs).not.toContain("refreshInstructions")
    expect(A(1, 0).system.i4b).toBe(false)
    expect((walk.A as any).results.some((r: string) => r.includes("instruction sources") || r.includes("Instruction refresh"))).toBe(false)
    expect(A(3, 3).updates).toBe(1)
  }
}, 600_000)

/** ICM's durable state for one session: its context-session row and its commits, as Core stores them. */
function snapshotState(db: NativeDatabase, sessionID: string) {
  const session = db.query("SELECT revision, state_version, state, enrolled_seq, released_seq, owner FROM _acf_context_session WHERE session_id=?").get(sessionID) as Record<string, unknown> | null
  const commits = db.query("SELECT revision, author_kind, delta_stale, normalized FROM _acf_context_commit WHERE session_id=? ORDER BY revision").all(sessionID)
  const records = db.query("SELECT kind, retired_rev FROM _acf_context_record WHERE session_id=? ORDER BY commit_rev, ordinal").all(sessionID)
  return { session: session && { ...session, state: session.state ? JSON.parse(String(session.state)) : null }, commits, records }
}
/** Twin comparison: replace each twin's own session, message and call identifiers with stable tokens. */
function normalize(value: unknown, twins: Twin[]) {
  // Revisions are event sequence numbers and reading times are clock values; both are compared separately.
  let text = JSON.stringify(value).replace(/"(revision|timeCreated)":\d+/g, '"$1":0')
  for (const twin of twins) text = text.replaceAll(twin.id!, "SESSION").replaceAll(`toolu_${twin.name.toLowerCase()}t`, "toolu_Xt")
  text = text.replace(/msg_[A-Za-z0-9]+/g, "MSG").replace(/"(id|recordID|recordId)":"[^"]+"/g, '"$1":"ID"')
  return JSON.parse(text)
}
