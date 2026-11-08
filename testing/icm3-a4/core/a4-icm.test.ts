// Author: Partner-Opus 2026-11-06T04:10-06:00
// ICM 3.x A4 cost/scale instrument. Derived from Core's CP-ocp-097 A5 harness (opencode-pr
// 380ba4319f, Partner-GPT): same real runner, native Anthropic protocol fixture, loopback fake
// HTTP and span tracer. Differences: the REAL ICM packet is activated as a Promise plugin; its
// owner hooks and plugin hooks are timed at Core's registration boundary; management state is
// built by ICM's own tools through scripted model tool calls. Test-only; never merge into product.
//
// Phases (A4_PHASE): seed | setup | measure. Arms (A4_ARM): icm | noop | stock.
import { expect, spyOn, test } from "bun:test"
import { Database as NativeDatabase } from "bun:sqlite"
import { heapStats, profile } from "bun:jsc"
import { dlopen, FFIType, ptr } from "bun:ffi"
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Cause, Context, Effect, Fiber, Layer, Option, Schema, Tracer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Agent } from "@opencode/core/agent"
import { reserveSequence } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Plugin } from "@opencode/core/plugin"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/core/session"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionCompaction } from "@opencode/core/session/compaction"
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
import { template } from "../suite"
import { createSeedCensus } from "./seed-census"

const env = process.env
const root = env.A4_ROOT
const enabled = root !== undefined
const phase = env.A4_PHASE ?? "measure"
const arm = env.A4_ARM ?? "icm"
const planFile = env.A4_PLAN ?? ""
const runID = env.A4_RUN_ID ?? "manual"
const runLabel = env.A4_LABEL ?? "smoke"
const owner = "partner-opus@context-management:ses_e4fcdacdcffeop9nbUETrGha9P"
const now = () => performance.now()
// CPU-profile clock alignment: a uniquely named 30 ms spin whose samples locate harness time in the profile.
function a4ProfileMarker() { const s = now(); let x = 0; while (now() - s < 30) x = (x * 31 + 7) | 0; return { start: s, end: now(), x } }
const stringify = JSON.stringify
const stats = (input: number[]) => {
  const sorted = [...input].sort((a, b) => a - b)
  const at = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] : null)
  return { n: sorted.length, mean: sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : null,
    p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted.at(-1) ?? null }
}

type SessionPlan = {
  id: string; index: number; size: number; kind: string
  // Setup geometry: the session grows in chunks; after each chunk ICM's own compress (with
  // preserved kept rows) and prune tools manage it, as real sessions accrue management.
  chunks?: number; intervals?: number; spread?: number; newest?: number; rawNewest?: number
  // Measurement script.
  turns?: number; toolKB?: number; usageMode?: "bytes" | "high" | "near"; withhold?: number; manage?: boolean; phaseTurns?: number; liveTurns?: number
}
type Plan = {
  model: { id: string; context: number; output: number; setupContext?: number }
  sessions: SessionPlan[]
  scenario: "sequential" | "concurrent"
  concurrent?: { seconds: number; warmup: number; interval: number; shape: "jitter" | "burst"; closedLoop?: { thinkSeconds: number }
    /** 100-session rate step: run these windows one after another in the same process (after any prewarm);
     * each has its own interval (offered rate = sessions / interval requests a second). A window whose turns do
     * not finish within `drainSeconds` of its end stops the sequence (saturated; higher rates are moot). */
    steps?: { interval: number; warmup: number; seconds: number }[]; drainSeconds?: number
    /** 100-session limits arms: a management mix. Sessions with index % managedModulo == 0 run every
     * managedTurnEvery-th turn with a high usage reading (capacity phase open: management renders); of those,
     * index % floorModulo == 0 runs one floor turn (a floorKB read with a near reading) on its first managed turn. */
    mix?: { managedModulo: number; managedTurnEvery: number; floorModulo?: number; floorKB?: number } }
  bodies: { userBytes: number; textBytes: number; toolBytes: number[] }
  storage?: "inline" | "split"
  setupMaxBytes?: number
  normalizeAbove?: number
}
type Sample = {
  session: string; index: number; step: number; turn: number; kind: string; start: number; due?: number; ready?: number
  bytes?: number; phases: Record<string, number>; counts: Record<string, number>; icm: Record<string, number>
  core: Record<string, number>; serializationCalls: number; note?: string
  /** S4: each timed hook call and selected Core span in this request, as [name, start offset ms, duration ms]. */
  timeline?: [string, number, number][]
  /** D3 timer fix: ICM's own hook promises, from call to settlement (Core may stop waiting earlier). */
  own?: Record<string, number>
}
type State = {
  id: Session.ID; plan: SessionPlan; index: number; samples: Sample[]; active?: Sample; requested: number
  script: Array<(body: any) => unknown[]>; turn: number; due: number[]; waiting?: boolean; done?: boolean
  turns: { due: number; start: number; ended?: number; kind?: string; window?: number }[]
  /** Mix: the next a4read's size (one floor read), then cleared; whether this session's floor turn ran. */
  bigNext?: number; floored?: boolean
}

const plan: Plan = enabled ? JSON.parse(readFileSync(planFile, "utf8")) : ({ sessions: [] } as unknown as Plan)
const states = new Map<string, State>()
const spans = new WeakMap<Tracer.AnySpan, { session?: State; start: number }>()
const names = new Map<string, { n: number; ms: number }>()
const hookLog: { at: number; session: string; hook: string; ms: number }[] = []
const hookErrors: { at: number; session: string; hook: string; ms: number; name?: string; message: string; stack: string }[] = []
const ownsLog: { at: number; session: string; ms: number; answer?: unknown }[] = []
// D3 timer fix: ICM's own hook promises timed to settlement, wrapped where ICM hands them to the plugin context.
const ownLog: { at: number; session: string; hook: string; ms: number; passes?: number; rejected?: true; overlap?: number; afterReady?: true; afterEnd?: true; phantom?: true }[] = []
// D3 timer drain (recheck ff3edd5f section 5): own promises still in flight, so the run can report what was
// outstanding when the measured program ended, what the plugin teardown drained, and anything forced.
const pendingOwn = new Map<number, { hook: string; session: string; start: number; done: Promise<unknown> }>()
// Final cold scope: event-loop passes spanned by each own hook. A setImmediate ticker runs only while an own hook is
// pending and ticks once per pass, so `passes` counts the sequential loop passes a hook took (steps under load).
// Opt-in (A4_PASSES=1): on an otherwise idle loop the ticker spins, which inflated a single cold request's time and
// CPU by about half in claim #1964; keep it to saturated runs, where it adds one callback per pass.
const passCounting = process.env.A4_PASSES === "1"
let loopPasses = 0, passTicking = false
const passTick = () => { loopPasses++; if (pendingOwn.size > 0) setImmediate(passTick); else passTicking = false }
let ownSeq = 0, programEnd: number | undefined
// Timer calibration plants (A4_OWN_PLANT), applied to ICM's own promise at the plugin boundary:
//   late:<hook>:<ms>     the hook's promise settles <ms> after ICM's own result (completion after ready);
//   reject:<hook>:<n>    the n-th call of the hook rejects after ICM's own result (a rejection);
//   overlap:<hook>:<ms>  each call also starts a phantom entry of the same hook and session, settling after <ms>
//                        (overlapping callbacks, recorded as distinct samples).
const ownPlant = (() => { const [kind, hook, value] = (env.A4_OWN_PLANT ?? "").split(":")
  return kind ? { kind, hook, value: Number(value) } : undefined })()
let ownPlantCalls = 0
// D3 heap probe (A4_HEAP_PROBE=1, probe runs only, never timing runs): a full GC and heap sample after ICM's own
// context callback returns (a management render's retained read, P2, is then held) and when the request reaches
// the fake provider (prepared has released it). Each sample first waits until the process row-index pool's
// accounted bytes are stable (a finishing seed has published or been dropped), so a seed in flight is not
// counted as either state. The harness itself keeps no reference to rows, requests or Core results.
const heapProbe = env.A4_HEAP_PROBE === "1"
const poolUsed = (): number => {
  const pool = (globalThis as Record<symbol, any>)[Symbol.for("icm.coordination")]?.holder?.rowIndexPool // the coordination envelope
  let total = 0
  for (const member of pool?.members ?? []) total += member.used()
  return total
}
// Gap Phase 2 review c747e685 S1: G5's finishing seeds are detached promises, outside every budgeted hook. The pool
// members expose them read-only (RowIndexPoolMember.finishing, absent before gap Phase 2), so the harness can wait for
// them before closing cost or heap figures, or report what was still outstanding. ICM itself waits on nothing here.
const poolMembers = (): any[] => [...((globalThis as Record<symbol, any>)[Symbol.for("icm.coordination")]?.holder?.rowIndexPool?.members ?? [])]
const finishingSeeds = (): Promise<void>[] => poolMembers().flatMap((member) => member.finishing?.() ?? [])
// Recheck 7d0f13d8 R1: observed repeatedly (probe tick, every own-hook settlement, program end), remembered until settled.
const seedCensus = createSeedCensus(poolMembers)
const retainedBytes = (): number =>
  (globalThis as Record<symbol, any>)[Symbol.for("icm.coordination")]?.holder?.recoveryRetention?.usedBytes ?? 0
// 100-session (director 2026-11-07): the main thread's own CPU time. Bun's performance.eventLoopUtilization
// is a stub (it returns zeros), so this reads GetThreadTimes for the calling thread on Windows; every call is
// made from the main thread. It excludes GC helper, JIT compiler and SQLite/IO threads, which process.cpuUsage()
// includes. Calibrated with A4_MAIN_PLANT (a planted busy-wait of known duty cycle).
const mainThreadCpuMs: () => number | undefined = (() => {
  if (process.platform !== "win32") return () => undefined
  try {
    const k = dlopen("kernel32.dll", { GetCurrentThread: { args: [], returns: FFIType.ptr },
      GetThreadTimes: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 } })
    const self = k.symbols.GetCurrentThread(), buf = new BigUint64Array(4)
    return () => k.symbols.GetThreadTimes(self, ptr(buf), ptr(buf.subarray(1)), ptr(buf.subarray(2)), ptr(buf.subarray(3)))
      ? Number(buf[2] + buf[3]) / 10_000 : undefined
  } catch { return () => undefined }
})()
const processCpuMs = () => { const c = process.cpuUsage(); return (c.user + c.system) / 1000 }
const settledPool = async () => {
  // Finishing seeds first (bounded 2 s, re-observing), then a stable pool total; never settled while one is pending.
  const seeds = await seedCensus.drain(2000)
  let last = poolUsed(), stable = 0
  for (let n = 0; n < 80 && stable < 2; n++) {
    await new Promise((resolve) => setTimeout(resolve, 25))
    const used = poolUsed()
    stable = used === last ? stable + 1 : 0
    last = used
  }
  seedCensus.observe()
  const outstanding = seedCensus.pending().length
  return { poolUsed: last, settled: stable >= 2 && seeds.normal && outstanding === 0, seedsWaited: seeds.observed, seedsOutstanding: outstanding }
}
const heapSample = async () => {
  const pool = await settledPool()
  Bun.gc(true)
  return { ...pool, heap: heapStats().heapSize, heapUsed: process.memoryUsage().heapUsed, rss: process.memoryUsage().rss }
}
const toolLog: { session: string; ms: number; tool: string; attrs?: Record<string, unknown> }[] = []
const loop: { at: number; ms: number }[] = []
const memory: { at: number; rss: number; heap: number; main?: number; cpu?: number; pool?: number; retained?: number; seeds?: number }[] = []
const peaks = { pool: 0, poolAt: 0, retained: 0, retainedAt: 0, seeds: 0, seedsAt: 0 }
let plantBusyMs = 0
const retentionWatch: { peak: number; peakAt: number; reservations: number; ceilingBytes: number | null } = { peak: 0, peakAt: 0, reservations: 0, ceilingBytes: null }
const counters = { requests: 0, serializations: 0, toolExecutions: 0, unexpected: 0 }
const failures: string[] = []
const sideRequests: string[] = []
// Active ICM hook per session; Core domain-API spans that end while a hook is active are charged to it.
const inHook = new Map<string, { hook: string; depth: number }>()
const domainSpan = /^(ContextView\.|ContextReadings\.|ContextStore\.|ContextCommit\.|ContextLabelMap\.|ContextOrdinals\.|ContextSelection\.|ContextSnapshot\.|Session\.changes|SessionHistory\.)/
const outline = (s: string) => (s.length > 400 ? s.slice(0, 400) + "…" : s)
// Calibration plants (A4_PLANT), run inside the timed owner.project wrapper: "noop" adds only the
// wrapper step; "delay20" busy-waits 20 ms; "scan" is an O(stored rows) pass, 512 chars per row.
const plant = env.A4_PLANT
const plantText = "x".repeat(97) + "calibration-row-body".repeat(40)
let plantSink = 0
const plantWork = (sid: string | undefined) => {
  const start = now()
  if (plant === "delay20") while (now() - start < 20) plantSink++
  else if (plant === "scan") {
    const rows = (sid ? states.get(sid)?.plan.size : undefined) ?? 0
    for (let r = 0; r < rows; r++) for (let i = 0; i < 512; i++) plantSink = (plantSink * 31 + plantText.charCodeAt((r + i) % plantText.length)) | 0
  }
  const s = sample(sid ? states.get(sid) : undefined)
  if (s) s.phases.plant = (s.phases.plant ?? 0) + (now() - start)
}

// SQLite instrument. ICM's calls into Core run through the plugin bridge outside this tracer, so the
// domain spans are invisible; every Core query, however, ends in a bun:sqlite statement call. Wrap
// Statement.all/values/get/run (time includes any busy wait) and attribute each call to the hook
// active for its session, else "host". The harness's own connection is excluded.
const dbStats = new Map<string, { n: number; ms: number; rows: number }>()
const sqlOf = new WeakMap<object, { sql: string; db: unknown }>()
type ProfileTrace = { timestamp: number; frames: { name: string; sourceURL?: string; line: number }[] }
let profileTraces: ProfileTrace[] | undefined
const windowJobs: Promise<{ startS: number; durS: number; begunMs: number; traces: ProfileTrace[] }>[] = []
let harnessDb: unknown
{
  const probeDb = new NativeDatabase(":memory:")
  const dbProto = Object.getPrototypeOf(probeDb) as Record<string, Function>
  probeDb.close()
  // Bun assigns a statement's fast-path all/values/get/run per instance, so the prototype cannot be
  // patched; wrap each statement once when query/prepare first returns it (query caches statements).
  for (const name of ["query", "prepare"]) {
    const original = dbProto[name]
    dbProto[name] = function (this: unknown, sql: string, ...rest: unknown[]) {
      const statement = original.call(this, sql, ...rest) as Record<string, Function> | undefined
      if (!statement || typeof statement !== "object" || sqlOf.has(statement) || this === harnessDb) return statement
      sqlOf.set(statement, { sql: String(sql), db: this })
      for (const method of ["all", "values", "get", "run"]) {
        const fn = statement[method]
        if (typeof fn !== "function") continue
        statement[method] = function (this: unknown, ...args: unknown[]) {
          const start = now()
          const result = fn.apply(this, args)
          dbCall(String(sql), now() - start, Array.isArray(result) ? result.length : result ? 1 : 0)
          return result
        }
      }
      return statement
    }
  }
}
function dbCall(sql: string, ms: number, rows: number) {
  const state = current()
  const sid = state?.id ?? soleHook()
  const hook = sid ? inHook.get(sid)?.hook : undefined
  const where = hook ?? "host"
  const head = sql.replace(/\s+/g, " ").trim().slice(0, 90)
  const key = `${where} | ${head}`
  const entry = dbStats.get(key) ?? { n: 0, ms: 0, rows: 0 }
  entry.n++; entry.ms += ms; entry.rows += rows
  dbStats.set(key, entry)
  const s = sample(state ?? (sid ? states.get(sid) : undefined))
  if (s) {
    s.counts[`db.${where}`] = (s.counts[`db.${where}`] ?? 0) + 1
    s.phases[`db.${where}`] = (s.phases[`db.${where}`] ?? 0) + ms
    s.counts[`dbrows.${where}`] = (s.counts[`dbrows.${where}`] ?? 0) + rows
    // Per-request query identities inside ICM's hooks (S14/R-88/revision-refresh counting).
    if (where !== "host") {
      const list = ((s as unknown as { dbq?: unknown[] }).dbq ??= [])
      if (list.length < 400) list.push([where, head.slice(0, 70), +ms.toFixed(3), rows])
    }
  }
}

const sample = (state: State | undefined) => (state?.active && state.active.ready === undefined ? state.active : undefined)
const add = (state: State | undefined, key: string, ms: number) => {
  const s = sample(state)
  if (s) s.phases[key] = (s.phases[key] ?? 0) + ms
}
const ancestor = (parent: Option.Option<Tracer.AnySpan>): State | undefined => {
  if (Option.isNone(parent)) return
  const previous = spans.get(parent.value)?.session
  if (previous) return previous
  if (parent.value._tag !== "Span") return
  const id = parent.value.attributes.get("a4.session")
  return typeof id === "string" ? states.get(id) : ancestor(parent.value.parent)
}
const current = () => {
  const fiber = Fiber.getCurrent()
  if (!fiber) return
  const parent = Context.getOption(fiber.context, Tracer.ParentSpan)
  return Option.isSome(parent) ? (spans.get(parent.value)?.session ?? ancestor(parent)) : undefined
}
// Sequential scenarios have one live session; concurrent attribution of untraced domain calls is
// by the unique in-hook session only when exactly one is in a hook.
const soleHook = () => (inHook.size === 1 ? [...inHook.keys()][0] : undefined)
const tracer = Tracer.make({
  span(options) {
    const span = new Tracer.NativeSpan(options)
    const state = ancestor(options.parent)
    const data = { session: state, start: now() }
    spans.set(span, data)
    if (state && options.name === "SessionRunner.prepareContext") {
      const s: Sample = { session: state.id, index: state.samples.length, step: state.requested, turn: state.turn,
        kind: state.plan.kind, start: now(), due: state.due[state.requested], phases: {}, counts: {}, icm: {}, core: {},
        serializationCalls: 0 }
      state.active = s
      state.samples.push(s)
    }
    const end = span.end.bind(span)
    span.end = (time, exit) => {
      const elapsed = now() - data.start
      end(time, exit)
      const entry = names.get(span.name) ?? { n: 0, ms: 0 }
      entry.n++
      entry.ms += elapsed
      names.set(span.name, entry)
      const owner = state ?? states.get(soleHook() ?? "")
      const s = sample(owner)
      if (s) s.counts[span.name] = (s.counts[span.name] ?? 0) + 1
      if (span.name === "SessionContext.load") add(state, "loadInclusive", elapsed)
      if (s && /^(SessionContext\.load|ContextLoad\.render|SessionModelRequest\.prepare|ContextFloor\.run|ContextCommit\.prepare|SessionRunner\.settleStaleTools|SessionRunner\.prepareContext)$/.test(span.name))
        (s.timeline ??= []).push([span.name, Math.round(data.start - s.start), Math.round(elapsed)])
      if (span.name === "ContextLoad.render") add(state, "presentation", elapsed)
      if (span.name === "SessionModelRequest.prepare") add(state, "preparationInclusive", elapsed)
      if (span.name === "SessionRunner.settleStaleTools") add(state, "settleStaleTools", elapsed)
      if (span.name === "Tool.execute") {
        // Tool execution follows the response whose step called it: charged to that sample.
        const attrs = Object.fromEntries([...span.attributes].map(([k, v]) => [k, typeof v === "string" ? v.slice(0, 80) : v]))
        const tool = String(attrs["tool.name"] ?? attrs["tool"] ?? attrs["tool.id"] ?? "?")
        toolLog.push({ session: state?.id ?? "?", ms: elapsed, tool, attrs: toolLog.length < 3 ? attrs : undefined })
        const last = state?.samples.at(-1)
        if (last) last.phases[`tool.${tool}`] = (last.phases[`tool.${tool}`] ?? 0) + elapsed
      }
      if (domainSpan.test(span.name)) {
        const sid = state?.id ?? soleHook()
        const hook = sid ? inHook.get(sid) : undefined
        if (hook && s) s.core[`${hook.hook}:${span.name}`] = (s.core[`${hook.hook}:${span.name}`] ?? 0) + elapsed
      }
    }
    return span
  },
})

// Deterministic realistic payloads (ASCII; JSC stores them as 8-bit strings).
const line = "  const value = inspect(record.path, { depth: 4, rows: [1, 2, 3], status: 'ok' }) // a4\n"
const payload = (length: number, seed: string) =>
  `${seed}\n` + line.repeat(Math.ceil(length / line.length)).slice(0, Math.max(0, length - seed.length - 1))
const hash = (n: number) => ((n * 2654435761) >>> 0) / 4294967296
const toolBytes = (row: number) => {
  const sizes = plan.bodies.toolBytes
  return sizes[Math.floor(hash(row) * sizes.length)]
}
const isUser = (row: number) => row % 200 === 1
const messageID = (s: number, row: number) => `msg_a4_${s}_${String(row).padStart(6, "0")}`
const callID = (row: number) => `toolu_a4r${String(row).padStart(6, "0")}`

// ---------- scripted responses ----------
const block = (index: number, content: unknown[]) => content.map((c) => ({ index, ...(c as object) }))
const sse = (input: { text?: string; tools?: { name: string; input: unknown }[]; usage: number; step: number }) => {
  const events: unknown[] = [
    { type: "message_start", message: { id: `msg_a4_${input.step}`, role: "assistant", type: "message", model: plan.model.id, content: [],
      usage: { input_tokens: Math.max(1, Math.round(input.usage)), output_tokens: 1 } } },
  ]
  let index = 0
  events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } })
  events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: input.text ?? `scripted step ${input.step}` } })
  events.push({ type: "content_block_stop", index })
  for (const tool of input.tools ?? []) {
    index++
    events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_a4s${input.step}_${index}_${Math.floor(Math.random() * 1e9)}`, name: tool.name, input: {} } })
    events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: stringify(tool.input) } })
    events.push({ type: "content_block_stop", index })
  }
  events.push({ type: "message_delta", delta: { stop_reason: input.tools?.length ? "tool_use" : "end_turn" }, usage: { output_tokens: 12 } })
  events.push({ type: "message_stop" })
  return sseEvents(...(events as Parameters<typeof sseEvents>))
}
void block

// Map stored seq -> presented label from the actual request: every message carries Core's label.
const labelsOf = (body: any) => {
  const text = stringify(body.messages)
  const found = new Set<string>()
  for (const m of text.matchAll(/<icm-id>(msg\d+)<\/icm-id>/g)) found.add(m[1])
  return found
}
const labelFor = (seq: number) => `msg${String(seq).padStart(4, "0")}`

test.skipIf(!enabled)("ICM 3.x A4 cost/scale (opt-in)", async () => {
  if (!root || !/^C:\\ai-work\\testing\\_test-runs\\icm3-a4-[a-z0-9-]+$/i.test(root)) throw new Error("Unsafe A4_ROOT")
  const marker = JSON.parse(readFileSync(path.join(root, "test-root-owner.json"), "utf8"))
  expect(marker.owner_session).toBe("ses_e4fcdacdcffeop9nbUETrGha9P")
  const filename = env.A4_DB!
  const network: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = Object.assign((input: unknown) => {
    const url = String(input instanceof Request ? input.url : input)
    // ICM's own loopback IPC is a separate server; the harness itself never fetches.
    network.push(url)
    return Promise.reject(new Error("A4 forbids network"))
  }, { preconnect: originalFetch.preconnect }) as typeof fetch
  const log = (line: string) => appendFileSync(path.join(root, `progress-${runID}.log`), `${new Date().toISOString()} ${line}\n`)

  const context = phase === "setup" || phase === "normalize" ? (plan.model.setupContext ?? plan.model.context) : plan.model.context
  // The harness resolves the model directly (no catalog), so it applies what ICM's catalog transform
  // (lib/host/v2/model-defaults.ts) sets for compact-mapped Claude: notices.default = "refuse".
  const delivery = (plan.model as { notices?: "allow" | "refuse" }).notices ?? "refuse"
  const selected = { ...model("api", plan.model.id), limit: { context, output: plan.model.output },
    ...(delivery === "refuse" ? { notices: { default: "refuse" as const } } : {}) }
  const transport = selected.model.route.transport
  selected.model = selected.model.route.with({ endpoint: { baseURL: "http://127.0.0.1:1/a4/" }, transport: {
    ...transport,
    prepare: (input) => transport.prepare({ ...input, encodeBody: (body) => {
      const start = now()
      const output = input.encodeBody(body)
      const id = input.request.http?.headers?.["x-opencode-session-id"]
      const state = id ? states.get(id) : undefined
      if (sample(state)) { add(state, "serialization", now() - start); state!.active!.serializationCalls++; counters.serializations++ }
      return output
    } }),
  } }).model({ provider: "anthropic", id: plan.model.id })

  const http = Layer.succeed(HttpClient.HttpClient, HttpClient.make((request) => Effect.gen(function* () {
    const id = request.headers["x-opencode-session-id"]
    const state = states.get(id)
    // Side requests (session title generation) are answered and counted, never timed.
    if (!state?.active || state.active.ready !== undefined) {
      counters.unexpected++
      if (counters.unexpected <= 3) sideRequests.push(`side request ${request.url} sid=${id} active=${!!state?.active} body=${outline(new TextDecoder().decode((request.body as { body: Uint8Array }).body).slice(0, 300))}`)
      return HttpClientResponse.fromWeb(request, new Response(sse({ usage: 10, step: -1, text: "A4 title" }), { headers: { "content-type": "text/event-stream" } }))
    }
    if (request.body._tag !== "Uint8Array") return yield* Effect.die(new Error(`Unserialized ${request.body._tag}`))
    const s = state.active
    if (heapProbe) ((s as any).heap ??= {}).ready = yield* Effect.promise(heapSample)
    s.ready = now()
    s.bytes = request.body.body.byteLength
    counters.requests++
    const step = state.requested++
    let body: any
    const parse = () => (body ??= JSON.parse(new TextDecoder().decode((request.body as unknown as { body: Uint8Array }).body)))
    // Provider usage: an approximate count of the actually sent request, so ICM's bound readings
    // and figures are realistic. "high" places the figure inside capacity management for setup.
    // ICM measures against the input limit (the context figure), not context minus output.
    const usageTokens = state.plan.usageMode === "high" ? Math.round(context * 0.92)
      : state.plan.usageMode === "near" ? Math.round(context * 0.75)
      : Math.round(s.bytes / 4)
    s.counts["usage.reported"] = usageTokens
    const scripted = state.script.shift()
    let tools: { name: string; input: unknown }[] = []
    if (scripted) tools = scripted(parse()) as typeof tools
    else if (state.requested % 3 !== 0) {
      tools = [{ name: "a4read", input: { kb: state.bigNext ?? state.plan.toolKB ?? 8 } }]
      state.bigNext = undefined
    }
    if (env.A4_VERIFY === "1" && step === 0) {
      const labels = labelsOf(parse())
      s.note = `labels=${labels.size} system=${stringify(parse().system ?? "").length}`
    }
    // Model/tool latency is outside the attempt in sequential gates (no sleep); concurrent shapes it.
    if (plan.scenario === "concurrent" && tools.length && state.due[state.requested] !== undefined) {
      state.waiting = true
      yield* Effect.sleep(Math.max(0, state.due[state.requested] - now())).pipe(Effect.ensuring(Effect.sync(() => { state.waiting = false })))
    }
    return HttpClientResponse.fromWeb(request, new Response(sse({ tools, usage: usageTokens, step }), { headers: { "content-type": "text/event-stream" } }))
  })))

  const xdg = env.A4_XDG ?? root
  const global = Global.layerWith({ data: path.join(xdg, "data"), cache: path.join(xdg, "cache"), config: path.join(xdg, "config"),
    state: path.join(xdg, "state"), tmp: path.join(xdg, "tmp"), systemTmp: path.join(xdg, "tmp"), bin: path.join(xdg, "cache", "bin"),
    log: path.join(xdg, "data", "log"), repos: path.join(xdg, "data", "repos") })
  // The project directory is fixed per root: a session is bound to its location, so arms with private
  // XDG roots must share it.
  const ref = Location.Ref.make({ directory: AbsolutePath.make(env.A4_PROJECT ?? path.join(xdg, "project")) })
  const graph = makePluginRunnerTestLayer([
    Global.node.replace(global), Location.node.replace(Layer.succeed(Location.Service, location(ref))),
    Database.node.replace(Database.configured({ path: filename })),
    LayerNodePlatform.httpClient.replace(http), Snapshot.node.replace(Snapshot.noopLayer),
    ToolOutput.node.replace(outputs),
    SessionRunnerModel.node.replace(Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(selected) })),
  ])
  const base = SessionModelRequest.baseTranscript
  const conversion = spyOn(SessionModelRequest, "baseTranscript").mockImplementation((input) => {
    conversion.mockClear()
    const start = now()
    const output = base(input)
    add(current(), "coreConversion", now() - start)
    const s = sample(current())
    if (s) s.counts["core.baseTranscript"] = (s.counts["core.baseTranscript"] ?? 0) + 1
    return output
  })
  let probe: ReturnType<typeof setTimeout> | undefined
  const tick = () => {
    const expected = now() + 20
    probe = setTimeout(() => {
      const at = now()
      loop.push({ at, ms: Math.max(0, at - expected) })
      // 100-session: the process row-index pool and recovery-retention totals, peaked at every tick.
      const pool = poolUsed(), retained = retainedBytes()
      if (pool > peaks.pool) { peaks.pool = pool; peaks.poolAt = at }
      if (retained > peaks.retained) { peaks.retained = retained; peaks.retainedAt = at }
      seedCensus.observe()
      const seeds = finishingSeeds().length
      if (seeds > peaks.seeds) { peaks.seeds = seeds; peaks.seedsAt = at }
      if (loop.length % 25 === 0) memory.push({ at, rss: process.memoryUsage().rss, heap: process.memoryUsage().heapUsed,
        main: mainThreadCpuMs(), cpu: processCpuMs(), pool, retained, seeds })
      tick()
    }, 20)
  }
  const out: Record<string, unknown> = { schema: 1, phase, arm, label: runLabel, runID, plan: planFile, bun: Bun.version, pid: process.pid }
  try {
    const program = () => Effect.gen(function* () {
      const sessions = yield* Session.Service
      const owners = yield* ContextOwners.Service
      const hooks = yield* PluginHooks.Service
      const plugins = yield* Plugin.Service
      const db = (yield* Database.Service).db
      const runner = yield* SessionRunner.Service
      yield* (yield* SessionCompaction.Service).transform((editor) => editor.configure({ auto: false, buffer: 20000 }))
      yield* (yield* Agent.Service).transform((editor) => editor.update(Agent.defaultID, (agent) => { agent.mode = "primary"; agent.steps = 8 }))
      yield* (yield* Tool.Service).transform((editor) => editor.add({ name: "a4read", description: "model-free scripted read",
        options: { codemode: false }, input: Schema.Struct({ kb: Schema.optional(Schema.Number) }),
        execute: (input: { kb?: number }) => Effect.sync(() => { counters.toolExecutions++
          return { content: [{ type: "text" as const, text: payload(Math.round((input.kb ?? 8) * 1024), "scripted tool result") }] } }) }))

      // ---- timing wrappers at Core's registration boundary (no product code change) ----
      const timeEffect = <A, E, R>(sid: string | undefined, hook: string, effect: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
          const start = now()
          const key = sid ?? "?"
          const prior = inHook.get(key)
          inHook.set(key, { hook, depth: (prior?.depth ?? 0) + 1 })
          return effect.pipe(Effect.tapCause((cause) => Effect.sync(() => {
            // Throw attribution for Core's "context-owner hook failed" (a throw, not a timeout).
            if (Cause.hasInterruptsOnly(cause)) return
            const squashed = Cause.squash(cause) as { message?: string; name?: string; stack?: string }
            hookErrors.push({ at: start, session: key, hook, ms: now() - start, name: squashed?.name, message: String(squashed?.message ?? squashed).slice(0, 400),
              stack: String(squashed?.stack ?? "").split("\n").slice(1, 6).map((l) => l.trim()).join(" | ").slice(0, 600) })
          })), Effect.ensuring(Effect.sync(() => {
            const ms = now() - start
            const entry = inHook.get(key)
            if (entry && entry.depth > 1) inHook.set(key, { hook: prior!.hook, depth: entry.depth - 1 }); else inHook.delete(key)
            hookLog.push({ at: start, session: key, hook, ms })
            const st = states.get(key)
            const s = st?.active
            if (s) { s.icm[hook] = (s.icm[hook] ?? 0) + ms; (s.timeline ??= []).push([hook, Math.round(start - s.start), Math.round(ms)]) }
          })))
        })
      const register = owners.register
      ;(owners as { register: typeof owners.register }).register = (caller, input, source) => {
        const h = input.hooks
        const wrapped = {
          ...input,
          // Every argument is forwarded: Core passes owns a fourth, the parentage facts (Q-AR/Q-AS).
          owns: (sessionID: Session.ID, ...rest: unknown[]) => Effect.suspend(() => {
            const start = now()
            return (input.owns as (...a: unknown[]) => Effect.Effect<boolean>)(sessionID, ...rest).pipe(
              Effect.tap((answer) => Effect.sync(() => { ownsLog.push({ at: start, session: sessionID, ms: now() - start, answer }) })),
              Effect.tapCause(() => Effect.sync(() => { ownsLog.push({ at: start, session: sessionID, ms: now() - start, answer: "error" }) })))
          }),
          hooks: Object.fromEntries(Object.entries(h).map(([name, fn]) => [name, (facts: { sessionID?: string }) =>
            timeEffect(facts?.sessionID, `owner.${name}`, name === "project" && plant
              ? Effect.sync(() => plantWork(facts?.sessionID)).pipe(Effect.andThen((fn as (f: unknown) => Effect.Effect<unknown>)(facts)))
              : (fn as (f: unknown) => Effect.Effect<unknown>)(facts))])) as unknown as typeof h,
        } as typeof input
        return register(caller, wrapped, source)
      }
      // Plugin hooks: the host captured PluginHooks.register at build time, so time at dispatch.
      // Callbacks run inside the runner fiber, so the session comes from the fiber's span chain.
      // Under refuse, the guard wrapper times ICM's own callback apart from Core's refusal barrier.
      const trigger = hooks.trigger
      const triggerGuarded = hooks.triggerGuarded
      const timed = new Set(["context", "text.completed", "prompt", "title"])
      ;(hooks as { trigger: typeof hooks.trigger }).trigger = ((domain: string, name: string, event: unknown) => {
        const run = (trigger as Function)(domain, name, event) as Effect.Effect<unknown>
        if (domain !== "session" || !timed.has(name)) return run
        return Effect.suspend(() => timeEffect(current()?.id, `dispatch.${name}`, run))
      }) as typeof hooks.trigger
      ;(hooks as { triggerGuarded: typeof hooks.triggerGuarded }).triggerGuarded = ((domain: string, name: string, event: unknown, guard: Function) =>
        Effect.suspend(() => {
          const sid = current()?.id
          return timeEffect(sid, `dispatch.${name}`, (triggerGuarded as Function)(domain, name, event,
            (ownerInfo: { id: string } | undefined, run: Function) =>
              guard(ownerInfo, (ev: unknown) => {
                const timedRun = timeEffect(sid, `plugin.${ownerInfo?.id ?? "?"}.${name}`, run(ev) as Effect.Effect<void>)
                // D3 heap probe: outside every Core-budgeted owner hook (the plugin context hook is awaited).
                return heapProbe && name === "context" && ownerInfo?.id === "icm" ? timedRun.pipe(Effect.tap(() => Effect.promise(async () => {
                  const s = sample(sid ? states.get(sid) : undefined)
                  if (s) ((s as any).heap ??= {}).context = await heapSample()
                }))) : timedRun
              })) as Effect.Effect<unknown>)
        })) as typeof hooks.triggerGuarded

      // ---- arm activation ----
      const activateStart = now()
      // Production-shaped callback count (director 2026-11-06): A4_CALLBACKS is the total number of
      // guarded session context callbacks a request carries, as with Sean's plugin set (ICM 1, ISC 1,
      // SAMS 2, Claude OAuth 1 = 5). The arm's own callback counts (ICM 1, noopctx 1, empty owner 0);
      // stock stands for that set with ICM removed (target - 1). The rest are empty extra plugins.
      const callbackTarget = env.A4_CALLBACKS ? Number(env.A4_CALLBACKS) : 0
      const own = arm === "icm" || arm === "noopctx" ? 1 : 0
      const extraCount = callbackTarget ? Math.max(0, (arm === "stock" ? callbackTarget - 1 : callbackTarget) - own) : 0
      const extras = Array.from({ length: extraCount }, (_, n) => {
        const definition = PluginPromise.fromPromise({ id: `a4-extra-${n + 1}`, async setup(ctx: { session?: { hook(name: string, cb: (event: unknown) => unknown): Promise<unknown> } }) {
          await ctx.session!.hook("context", () => {})
        } } as never)
        return { id: definition.id, revision: "a4-extra", effect: definition.effect }
      })
      out.callbacks = { target: callbackTarget, own, extra: extraCount }
      if (arm === "stock" && extras.length) yield* plugins.activate(extras)
      if (arm === "icm") {
        const packet = env.A4_PACKET!
        // 100-session limits override (harness only): ICM's process pools live in the coordination holder,
        // created on first use. Creating the envelope first with other budgets changes the limits without a lib
        // hook. Its shape must match the packet's protocol 3, or ICM's coordinationHolder() refuses loudly.
        // The envelope is always created here, so the recovery-retention total can be watched exactly: a held read
        // lasts from a render to its prepared, often shorter than the 20 ms tick. Its budget object, ICM's own
        // default (created by ICM through the setter) or the override, is wrapped so every reservation and release
        // updates the peak. The pool is sampled per tick (indexes are long-lived).
        const poolMb = Number(env.A4_POOL_BUDGET_MB ?? 0), ceilingMb = Number(env.A4_RETENTION_CEILING_MB ?? 0)
        // Heap ballast (G5 burst-tail discriminator): retain objects shaped like stored-row index skeleton entries,
        // A4_BALLAST_MB of them by heap growth, for the whole run, so a G5-off arm carries a G5-sized live heap.
        {
          const target = Number(env.A4_BALLAST_MB ?? 0) * 1024 * 1024
          if (target > 0) {
            Bun.gc(true)
            const before = heapStats().heapSize, started = performance.now()
            const ballast: unknown[] = []
            for (let n = 0; ; n++) {
              for (let k = 0; k < 2000; k++, n++) ballast.push({ id: `msg_ballast_${n}`, type: "assistant", seq: n, toolDemand: false, unsettled: false,
                row: { id: `msg_ballast_${n}`, type: "assistant", seq: n, agent: "build", model: { providerID: "anthropic", id: "claude" }, finish: "stop",
                  time: { created: n, completed: n + 1 }, content: [{ type: "text", time: { start: n } }, { type: "tool", id: `call_ballast_${n}`, name: "read",
                    time: { created: n }, state: { status: "completed", title: `read ${n}`, time: { start: n, end: n + 1 } } }] }, bytes: 1300 })
              if (heapStats().heapSize - before >= target) break
            }
            ;(globalThis as Record<string, unknown>).__a4Ballast = ballast
            Bun.gc(true)
            ;(out as Record<string, unknown>).ballast = { targetMB: target / 2 ** 20, objects: ballast.length, heapGrowthMB: (heapStats().heapSize - before) / 2 ** 20, ms: performance.now() - started }
          }
        }
        {
          const slot = Symbol.for("icm.coordination"), g = globalThis as Record<symbol, any>
          if (g[slot]) throw new Error("A4: the ICM coordination envelope already exists before activation")
          const holder: Record<string, unknown> = { logs: { writeChains: new Map(), ensuredLogDirs: new Set(), sessionStartDates: new Map() } }
          let budget: { ceilingBytes: number; usedBytes: number } | undefined
          // In place: ICM keeps the object its `??=` assigned (the expression's value), so a copy would go unseen.
          const instrument = (v: { ceilingBytes: number; usedBytes: number }) => {
            let used = v.usedBytes
            Object.defineProperty(v, "usedBytes", { enumerable: true, configurable: true, get: () => used, set: (n: number) => {
              if (n > used) retentionWatch.reservations++
              used = n
              if (n > retentionWatch.peak) { retentionWatch.peak = n; retentionWatch.peakAt = now() } } })
            return v
          }
          Object.defineProperty(holder, "recoveryRetention", { enumerable: true, configurable: true,
            get: () => budget, set: (v) => { budget = v ? instrument(v) : v; retentionWatch.ceilingBytes = budget?.ceilingBytes ?? null } })
          if (poolMb > 0) holder.rowIndexPool = { budgetBytes: poolMb * 1048576, members: new Set(), overheadBytes: 1048576 }
          if (ceilingMb > 0) holder.recoveryRetention = { ceilingBytes: ceilingMb * 1048576, usedBytes: 0 }
          g[slot] = { protocolVersion: 3, holder }
          ;(out as Record<string, unknown>).limits = { poolBudgetMb: poolMb || null, retentionCeilingMb: ceilingMb || null }
          ;(out as Record<string, unknown>).retention = retentionWatch
        }
        const mod = yield* Effect.promise(() => import(pathToFileURL(path.join(packet, "server.js")).href))
        // D3 timer fix: Core times out preRender (and can stop waiting for others) while ICM's promise keeps
        // running on the same event loop. Time ICM's own promises to settlement, as `own.<hook>` and
        // `own.session.<event>`, beside the Core-waited `owner.<hook>` timers. Session ID from the first argument.
        const ownTimed = (name: string, fn: (...a: unknown[]) => unknown) => (...args: unknown[]) => {
          const sid = (args[0] as { sessionID?: string } | undefined)?.sessionID
          const s = sid ? states.get(sid)?.active : undefined, start = now(), key = ++ownSeq, passStart = loopPasses
          if (passCounting && !passTicking) { passTicking = true; setImmediate(passTick) }
          const overlap = [...pendingOwn.values()].filter((p) => p.hook === name && p.session === (sid ?? "?")).length
          const settle = (rejected: boolean, phantom = false) => {
            const ms = now() - start
            ownLog.push({ at: start, session: sid ?? "?", hook: name, ms, ...(passCounting ? { passes: loopPasses - passStart } : {}), ...(rejected ? { rejected: true as const } : {}),
              ...(overlap ? { overlap } : {}), ...(s?.ready !== undefined ? { afterReady: true as const } : {}),
              ...(programEnd !== undefined ? { afterEnd: true as const } : {}), ...(phantom ? { phantom: true as const } : {}) })
            if (s) { (s.own ??= {})[name] = (s.own[name] ?? 0) + ms; (s.timeline ??= []).push([`own.${name}`, Math.round(start - s.start), Math.round(ms)]) }
          }
          const plantFor = ownPlant && ownPlant.hook === name ? ownPlant : undefined
          if (plantFor?.kind === "overlap") {
            // A phantom same-hook, same-session entry in flight beside the real call: two distinct samples.
            const phantomKey = ++ownSeq
            const done = new Promise((resolve) => setTimeout(resolve, plantFor.value)).finally(() => { pendingOwn.delete(phantomKey); settle(false, true) })
            pendingOwn.set(phantomKey, { hook: name, session: sid ?? "?", start, done })
          }
          let result: unknown
          try { result = fn(...args) } catch (error) { settle(true); throw error }
          let call = Promise.resolve(result)
          if (plantFor?.kind === "late") call = call.then((value) => new Promise((resolve) => setTimeout(() => resolve(value), plantFor.value)))
          if (plantFor?.kind === "reject" && ++ownPlantCalls === plantFor.value)
            call = call.then(() => new Promise((_resolve, reject) => setTimeout(() => reject(new Error("A4 own-timer rejection plant")), 10)))
          const done = call.then((value) => { pendingOwn.delete(key); seedCensus.observe(); settle(false); return value },
            (error) => { pendingOwn.delete(key); seedCensus.observe(); settle(true); throw error })
          pendingOwn.set(key, { hook: name, session: sid ?? "?", start, done })
          return done
        }
        const wrapContext = (context: Record<string, unknown>) => new Proxy(context, { get(target, key, receiver) {
          if (key !== "register") return Reflect.get(target, key, receiver)
          return (input: { hooks?: Record<string, unknown> }) => (target.register as Function).call(target, { ...input,
            hooks: Object.fromEntries(Object.entries(input.hooks ?? {}).map(([n, f]) => [n, typeof f === "function" ? ownTimed(n, f as never) : f])) })
        } })
        const wrapSession = (session: Record<string, unknown>) => new Proxy(session, { get(target, key, receiver) {
          if (key !== "hook") return Reflect.get(target, key, receiver)
          return (name: string, cb: (...a: unknown[]) => unknown) => (target.hook as Function).call(target, name, ownTimed(`session.${name}`, cb))
        } })
        const wrapCtx = (ctx: Record<string, unknown>) => new Proxy(ctx, { get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver)
          if (key === "context" && value && typeof value === "object") return wrapContext(value as Record<string, unknown>)
          if (key === "session" && value && typeof value === "object") return wrapSession(value as Record<string, unknown>)
          return value
        } })
        const icmDefinition = mod.default as { setup(ctx: unknown): unknown }
        const definition = PluginPromise.fromPromise({ ...icmDefinition, setup: (ctx: unknown) => icmDefinition.setup(wrapCtx(ctx as Record<string, unknown>)) } as never)
        yield* plugins.activate([{ id: definition.id, revision: "a4", effect: definition.effect }, ...extras])
      } else if (arm === "noop" || arm === "noopctx") {
        // noopctx: the same empty owner plus an empty session context hook, so Core's refusal barrier
        // (session/refusal.ts guard, model-request.ts agentHook) runs under refuse without any ICM work.
        const definition = PluginPromise.fromPromise({ id: "icm", async setup(ctx: { context?: { register(r: unknown): Promise<unknown> }; session?: { hook(name: string, cb: (event: unknown) => unknown): Promise<unknown> } }) {
          if (!ctx.context) throw new Error("no context domain")
          if (arm === "noopctx") await ctx.session!.hook("context", () => {})
          await ctx.context.register({ owner: "icm", api: 1, labels: template, owns: async () => true, hooks: {
            preRender: async () => {}, project: async () => ({ figure: 1000, overTrigger: false }), floor: async () => ({}),
            prepared: async () => {}, lifecycle: async () => {} } })
        } } as never)
        yield* plugins.activate([{ id: definition.id, revision: `a4-${arm}`, effect: definition.effect }, ...extras])
      }
      out.activationMs = now() - activateStart
      const listed = yield* plugins.list()
      out.plugins = listed
      log(`activated ${arm} in ${out.activationMs}ms registered=${owners.registered()} db=${filename} plugins=${outline(stringify(listed))}`)
      if (arm !== "stock" && !owners.registered()) throw new Error(`owner not registered: ${stringify(listed)}`)

      // ---- sessions ----
      for (const sp of plan.sessions) {
        const id = Session.ID.make(sp.id)
        if (!(yield* sessions.get(id).pipe(Effect.orElseSucceed(() => undefined))))
          yield* sessions.create({ id, title: `A4 ${sp.kind} ${sp.index}`, location: ref })
        states.set(id, { id, plan: sp, index: sp.index, samples: [], requested: 0, script: [], turn: 0, due: [], turns: [] })
      }
      const native = new NativeDatabase(filename)
      harnessDb = native
      native.run("PRAGMA busy_timeout=5000")
      // Dense label ordinals exactly as Core's ContextOrdinals: index among numbered-type rows by seq.
      const numberedTypes = new Set(["user", "synthetic", "skill", "shell", "location-switched", "assistant", "compaction"])
      const ordinals = (sid: string) => {
        const rows = native.query("SELECT seq, type FROM session_message WHERE session_id=? ORDER BY seq").all(sid) as { seq: number; type: string }[]
        const map = new Map<number, number>()
        let n = 0
        for (const row of rows) if (numberedTypes.has(row.type)) map.set(row.seq, n++)
        return { map, rows }
      }
      const label = (o: Map<number, number>, seq: number) => {
        const n = o.get(seq)
        if (n === undefined) throw new Error(`no ordinal for seq ${seq}`)
        return `msg${String(n).padStart(4, "0")}`
      }
      const epoch = 1767225600000
      const insert = native.prepare("INSERT INTO session_message(id,session_id,type,seq,time_created,time_updated,data) VALUES(?,?,?,?,?,?,?)")
      const part = native.prepare("INSERT INTO session_part(message_id,session_id,ordinal,type,call_id,time_created,time_updated,data) VALUES(?,?,?,?,?,?,?,?)")
      // Untimed synthetic growth through a second native connection; the measured path never uses it.
      const seedChunk = (state: State, count: number) => Effect.gen(function* () {
        const top = native.query("SELECT max(coalesce((SELECT max(seq) FROM session_message WHERE session_id=?),0), coalesce((SELECT seq FROM event_sequence WHERE aggregate_id=?),0)) AS s").get(state.id, state.id) as { s: number }
        const first = top.s + 1
        native.transaction(() => {
          for (let i = 0; i < count; i++) {
            const seq = first + i
            const id = messageID(state.index, seq)
            const t = epoch + seq * 1000
            const time = { created: t, completed: t + 500 }
            if (i === 0) {
              insert.run(id, state.id, "user", seq, t, t, stringify({ text: payload(plan.bodies.userBytes, `question ${seq}`), time: { created: t } }))
              continue
            }
            const content = [
              { type: "text", text: payload(plan.bodies.textBytes, `investigation ${seq}`), time },
              { type: "tool", id: callID(seq), name: "read", state: { status: "completed", input: { filePath: `case/${seq}.md` },
                content: [{ type: "text", text: payload(toolBytes(seq), `document ${seq}`) }] }, time },
            ]
            // d0532f32 writes assistant content inline in the message row (projector.ts: "messages without
            // part rows are written inline"); session_part is a newer-release form, kept as an option.
            const split = plan.storage === "split"
            insert.run(id, state.id, "assistant", seq, t, t, stringify({ agent: "build", model: { providerID: "anthropic", id: plan.model.id },
              content: split ? [] : content, time, finish: "tool-calls" }))
            if (split) content.forEach((item, ordinal) => part.run(id, state.id, ordinal, item.type, "id" in item ? (item.id ?? null) : null, t, t, stringify(item)))
          }
        })()
        yield* reserveSequence(db, state.id, first + count - 1)
        return { first, last: first + count - 1 }
      })
      const drive = (state: State, text: string) => Effect.gen(function* () {
        state.requested = 0
        const turn = { due: now(), start: now() } as State["turns"][number]
        state.turns.push(turn)
        yield* sessions.prompt({ sessionID: state.id, text, resume: false })
        yield* runner.drain({ sessionID: state.id, force: false })
        turn.ended = now()
        state.turn++
      }).pipe(Effect.withSpan("a4.session", { attributes: { "a4.session": state.id } }))
      const toolResults = (state: State) => Effect.gen(function* () {
        const rows = (yield* sessions.context(state.id)) as unknown as { content?: { type: string; name?: string; id?: string; state?: Record<string, unknown> }[] }[]
        const results: string[] = []
        for (const m of rows) for (const c of m.content ?? [])
          if (c.type === "tool" && ["compress", "prune", "execute-management", "extract-distill"].includes(c.name ?? ""))
            results.push(`${c.name}:${String(c.state?.status)}:${outline(stringify(c.state?.content ?? c.state?.error ?? ""))}`)
        return results
      })

      tick()
      if (env.A4_PROFILE_MARKS === "1") (out as Record<string, unknown>).profileMarks = [a4ProfileMarker()]
      const startCPU = process.cpuUsage()
      const wallStart = now()
      if (phase === "setup") {
        // The session grows chunk by chunk; after each chunk one setup turn stages ICM's compress
        // (preserving the chunk's kept rows and every user row) and prune, then executes the queue.
        const ledger: Record<string, unknown[]> = {}
        for (const state of states.values()) {
          const sp = state.plan
          const chunks = sp.chunks ?? 1
          const per = Math.floor(sp.size / chunks)
          const groups = Math.max(1, Math.round((sp.intervals ?? chunks * 2) / chunks) - 1)
          const keptPer = Math.max(groups, Math.round((sp.spread ?? 900) / chunks))
          const newest = sp.newest ?? 100
          const rawNewest = sp.rawNewest ?? 10
          ledger[sp.id] = []
          let compressedThrough = 0
          // Priming turn: establishes a bound reading inside the enrollment and a capacity figure.
          state.plan.usageMode = "high"
          for (let c = 0; c < chunks; c++) {
            const chunk = yield* seedChunk(state, per)
            if (c === 0) { state.script.push(() => []); yield* drive(state, payload(400, `A4 prime ${sp.id}`)) }
            const last = c === chunks - 1
            // Kept rows: `groups` evenly spaced runs of kept rows inside the chunk.
            const body = Array.from({ length: per - 1 }, (_, i) => chunk.first + 1 + i)
            const kept = new Set<number>()
            const tail = last ? newest : 0
            const managed = body.slice(0, body.length - tail)
            for (let g = 0; g < groups; g++) {
              const hi = Math.floor(((g + 1) * managed.length) / groups) - 1
              const n = Math.floor(((g + 1) * keptPer) / groups) - Math.floor((g * keptPer) / groups)
              for (let j = 0; j < n && hi - j >= 0; j++) kept.add(managed[hi - j])
            }
            for (const seq of body.slice(body.length - tail)) kept.add(seq)
            const { map, rows } = ordinals(state.id)
            const range = rows.filter((r) => r.seq > compressedThrough && r.seq <= (managed.at(-1) ?? chunk.first))
            const omittable = range.filter((r) => r.type === "assistant" && !kept.has(r.seq))
            const start = omittable[0]?.seq
            const end = omittable.at(-1)?.seq
            const preserve = start === undefined ? [] : range.filter((r) => r.seq > start && r.seq < end! && numberedTypes.has(r.type) && (r.type !== "assistant" || kept.has(r.seq))).map((r) => r.seq)
            const prune = [...kept].filter((seq) => toolBytes(seq) > 4096 && !(last && seq > body[body.length - 1] - rawNewest))
            const entry = { chunk: c, first: chunk.first, last: chunk.last, start, end, preserve, prune, labels: {} as Record<string, string> }
            if (start !== undefined) {
              entry.labels = { start: label(map, start), end: label(map, end!) }
              const compress = { topic: `A4 unit ${c}`, content: { startId: label(map, start), endId: label(map, end!),
                summary: `A4 synthesis ${c}: ${payload(1400, "established findings")}` }, ...(preserve.length ? { preserve: preserve.map((s) => label(map, s)) } : {}) }
              state.script.push((req) => {
                const present = labelsOf(req)
                const wanted = [start, end!, ...preserve].map((s) => label(map, s)).filter((l) => !present.has(l))
                if (wanted.length) failures.push(`${sp.id} chunk ${c}: ${wanted.length} labels absent, e.g. ${wanted.slice(0, 4)}`)
                return [{ name: "compress", input: compress }]
              })
            }
            if (prune.length)
              state.script.push(() => [{ name: "prune", input: { ids: prune.map((seq) => `${label(map, seq)}-${callID(seq).slice(6, 12)}`) } }])
            state.script.push(() => [{ name: "execute-management", input: {} }])
            state.script.push(() => [])
            const t0 = now()
            yield* drive(state, payload(900, `A4 setup turn ${c} for ${sp.id}`))
            ;(ledger[sp.id] as unknown[]).push({ ...entry, ms: now() - t0, samples: state.samples.slice(-4).map((s) => ({ wall: (s.ready ?? now()) - s.start, icm: s.icm, phases: s.phases, bytes: s.bytes })) })
            compressedThrough = end ?? compressedThrough
            // Fail fast when the chunk's management did not apply: the presented request keeps the raw chunk.
            const settled = state.samples.at(-1)?.bytes ?? 0
            if (settled > (plan.setupMaxBytes ?? 8_000_000)) {
              const recent = (yield* toolResults(state)).slice(-4)
              throw new Error(`setup stalled at ${sp.id} chunk ${c}: final request ${settled} B; recent ICM results ${recent.join(" | ")}`)
            }
            if (c % 5 === 0 || last) log(`setup ${sp.id} chunk ${c}/${chunks} ${Math.round(now() - t0)}ms preserve=${preserve.length} prune=${prune.length} failures=${failures.length}`)
          }
          state.plan.usageMode = "bytes"
          state.script.push(() => [])
          yield* drive(state, payload(400, `A4 settle ${sp.id}`))
          const results = yield* toolResults(state)
          const bad = results.filter((r) => !r.includes(":completed:") || /refus|error|not in|cannot|rejected/i.test(r))
          ;(ledger[sp.id] as unknown[]).push({ results: results.length, bad: bad.slice(0, 20), badCount: bad.length })
          log(`setup ${sp.id} done results=${results.length} bad=${bad.length} ${bad.slice(0, 2).join(" | ")}`)
        }
        out.setup = ledger
      } else if (phase === "normalize") {
        // Fixed shown bytes: prune every remaining unreplaced shown seeded output above the threshold,
        // except the newest rawNewest, as one management application (stage prune, then execute).
        const record: Record<string, unknown> = {}
        for (const state of states.values()) {
          const sp = state.plan
          const { map } = ordinals(state.id)
          const omitted = new Set<string>()
          for (const r of native.query("SELECT targets FROM _acf_context_record WHERE session_id=? AND kind='omit' AND retired_rev IS NULL").all(state.id) as { targets: string }[])
            for (const t of JSON.parse(r.targets)) omitted.add(t)
          const replaced = new Set((native.query("SELECT target_message_id t FROM _acf_context_record WHERE session_id=? AND kind='replace' AND retired_rev IS NULL").all(state.id) as { t: string }[]).map((r) => r.t))
          const assistants = native.query("SELECT id, seq FROM session_message WHERE session_id=? AND type='assistant' ORDER BY seq").all(state.id) as { id: string; seq: number }[]
          const seeded = assistants.filter((r) => r.id === messageID(state.index, r.seq))
          const keepRaw = new Set(seeded.slice(-(sp.rawNewest ?? 10)).map((r) => r.seq))
          const targets = seeded.filter((r) => !omitted.has(r.id) && !replaced.has(r.id) && !keepRaw.has(r.seq) && toolBytes(r.seq) > (plan.normalizeAbove ?? 2048))
          if (!targets.length) { record[sp.id] = { pruned: 0 }; log(`normalize ${sp.id} nothing to prune`); continue }
          // The high reading arrives with step 0's response; the capacity phase is open from step 1.
          state.plan.usageMode = "high"
          state.script.push(() => [{ name: "a4read", input: { kb: 1 } }])
          state.script.push(() => [{ name: "prune", input: { ids: targets.map((r) => `${label(map, r.seq)}-${callID(r.seq).slice(6, 12)}`) } }])
          state.script.push(() => [{ name: "execute-management", input: {} }])
          state.script.push(() => [])
          yield* drive(state, payload(900, `A4 normalize ${sp.id}`))
          state.plan.usageMode = "bytes"
          state.script.push(() => [])
          yield* drive(state, payload(400, `A4 settle ${sp.id}`))
          const results = (yield* toolResults(state)).slice(-2)
          record[sp.id] = { pruned: targets.length, results, final: state.samples.at(-1)?.bytes }
          log(`normalize ${sp.id} pruned=${targets.length} final=${state.samples.at(-1)?.bytes} results ${results.join(" | ")}`)
        }
        ;(out as Record<string, unknown>).normalize = record
      } else if (plan.scenario === "sequential") {
        for (const state of states.values()) {
          const sp = state.plan
          const turns = sp.turns ?? 3
          for (let t = 0; t < turns; t++) {
            state.plan.usageMode = "bytes"
            let tag = "ordinary"
            // liveTurns: ordinary turns after the two withhold turns, with the withheld output still
            // live (phase closed) - the S14 delta-pull state (R-89/R-90).
            const live = sp.withhold ? sp.liveTurns ?? 0 : 0
            const firstWithhold = turns - (sp.manage ? 3 : 2) - live
            if (sp.phaseTurns && t >= firstWithhold - sp.phaseTurns && t < firstWithhold) {
              // Capacity management phase open (reading above the threshold), no staged operations.
              tag = "phase"
              state.plan.usageMode = "high"
            }
            if (sp.withhold && t >= firstWithhold && t < firstWithhold + 2) {
              // A large burst near the window: the floor must withhold, then stays live.
              tag = "withhold"
              if (t === firstWithhold) {
                state.plan.usageMode = "near"
                state.script.push(() => [{ name: "a4read", input: { kb: sp.withhold } }])
              }
            }
            if (live && t >= firstWithhold + 2 && t < firstWithhold + 2 + live) tag = "postlive"
            if (sp.manage && t === turns - 1) {
              tag = "manage"
              state.plan.usageMode = "high"
              const { map, rows } = ordinals(state.id)
              const target = rows.filter((r) => r.type === "assistant").slice(-60, -40)
              // The high reading arrives with step 0's response; management opens at step 1.
              state.script.push(() => [{ name: "a4read", input: { kb: sp.toolKB ?? 8 } }])
              state.script.push(() => [{ name: "compress", input: { topic: "A4 measured management", content: {
                startId: label(map, target[0].seq), endId: label(map, target.at(-1)!.seq), summary: `A4 measured: ${payload(800, "findings")}` } } }])
              state.script.push(() => [{ name: "execute-management", input: {} }])
              state.script.push(() => [])
            }
            state.plan.kind = `${sp.kind.split(":")[0]}:${tag}`
            yield* drive(state, payload(900, `A4 turn ${t} for ${sp.id}`))
            log(`turn ${sp.id} t=${t} ${tag} samples=${state.samples.length}`)
          }
          out.results ??= {}
          ;(out.results as Record<string, unknown>)[sp.id] = (yield* toolResults(state)).slice(-6)
        }
      } else {
        const c = plan.concurrent!
        // prewarm: one sequential cold turn per session before the schedule, so the window measures
        // steady state; its samples carry no due time and fall outside the concurrency window.
        if ((c as { prewarm?: boolean }).prewarm) {
          const t0 = now()
          for (const state of states.values()) {
            yield* sessions.prompt({ sessionID: state.id, text: payload(1120, `A4 prewarm for ${state.id}`), resume: false })
            yield* runner.drain({ sessionID: state.id, force: false })
          }
          ;(out as Record<string, unknown>).prewarmMs = now() - t0
          log(`prewarm done ${((now() - t0) / 1000).toFixed(1)}s`)
        }
        // 100-session: one window by default; a rate step runs several in sequence. Main-thread and process CPU
        // are sampled at each window's start and end (the actual sampling times are recorded, since a saturated
        // loop runs timers late). A planted busy-wait (A4_MAIN_PLANT "busy:<ms>:<periodMs>") calibrates them.
        const steps = c.steps?.length ? c.steps : [{ interval: c.interval, warmup: c.warmup, seconds: c.seconds }]
        const windows: Record<string, unknown>[] = []
        ;(out as Record<string, unknown>).windows = windows
        const [plantKind, plantMs, plantPeriod] = (env.A4_MAIN_PLANT ?? "").split(":")
        const plantTimer = plantKind === "busy" ? setInterval(() => { const s = now(); while (now() - s < Number(plantMs)) {} plantBusyMs += now() - s }, Number(plantPeriod)) : undefined
        ;(out as Record<string, unknown>).mainPlant = env.A4_MAIN_PLANT ?? null
        for (const [w, st] of steps.entries()) {
          const interval = st.interval * 1000
          const epoch0 = now()
          const runStart = epoch0 + st.warmup * 1000
          const runEnd = runStart + st.seconds * 1000
          const win: Record<string, unknown> = { window: w, interval: st.interval, sessions: states.size, offeredPerSecond: states.size / st.interval,
            start: runStart - wallStart, end: runEnd - wallStart, absStart: runStart, absEnd: runEnd }
          windows.push(win)
          if (w === 0) out.window = { start: runStart - wallStart, end: runEnd - wallStart, absStart: runStart, absEnd: runEnd }
          const sampleAt = (key: string, at: number) => setTimeout(() => { win[`${key}At`] = now(); win[`${key}Main`] = mainThreadCpuMs(); win[`${key}Cpu`] = processCpuMs(); win[`${key}Plant`] = plantBusyMs }, Math.max(0, at - now()))
          const startTimer = sampleAt("start", runStart), endTimer = sampleAt("end", runEnd)
          // Short JSC profile windows (A4_PROFILE_WINDOW "<startS>:<durS>,..." from the first window's start): the
          // sampler retains what it samples, so a whole 50-session run is not profiled (ordpath finding).
          if (w === 0) for (const [startS, durS] of (env.A4_PROFILE_WINDOW ?? "").split(",").filter(Boolean).map((x) => x.split(":").map(Number)))
            setTimeout(() => {
              const begun = now() - epoch0
              windowJobs.push((profile(() => new Promise((done) => setTimeout(done, durS * 1000)), Number(env.A4_PROFILE_INTERVAL ?? 500)) as unknown as Promise<{ stackTraces: { traces: ProfileTrace[] } }>)
                .then((r) => ({ startS, durS, begunMs: begun, traces: r.stackTraces.traces })))
            }, startS * 1000)
          const finished = yield* Effect.forEach([...states.values()], (state) => Effect.gen(function* () {
            // closedLoop (W4): a turn starts no earlier than its grid time, and no earlier than the previous
            // turn's end plus a think time, as an agent that waits for its reply would; its due is that start.
            let previousEnd: number | undefined
            for (let turn = 0; ; turn++) {
              const h = hash(state.index * 31 + turn)
              const phaseOffset = c.shape === "burst" ? (state.index / states.size) * 1000 : ((state.index * 0.61803398875) % 1) * interval * 3
              const grid = epoch0 + phaseOffset + turn * 3 * interval + (c.shape === "burst" ? 0 : (h - 0.5) * 1500)
              const due = c.closedLoop && previousEnd !== undefined ? Math.max(grid, previousEnd + c.closedLoop.thinkSeconds * 1000) : grid
              if (due >= runEnd) return
              yield* Effect.sleep(Math.max(0, due - now()))
              state.due = [0, 1, 2].map((step) => due + interval * step)
              state.requested = 0
              // Mix: a managed turn reports a high reading (capacity phase open from its second request); a
              // floor turn reports a near reading and returns one floorKB read, so its next request floors.
              const m = c.mix
              const managed = !!m && state.index % m.managedModulo === 0 && (turn + state.index) % m.managedTurnEvery === 0
              const floor = managed && !!m?.floorModulo && state.index % m.floorModulo === 0 && !state.floored
              state.plan.usageMode = managed ? (floor ? "near" : "high") : undefined
              if (floor) { state.bigNext = m!.floorKB ?? 1600; state.floored = true }
              const tr = { due, start: now(), kind: floor ? "floor" : managed ? "managed" : "ordinary", window: w } as State["turns"][number]
              state.turns.push(tr)
              yield* sessions.prompt({ sessionID: state.id, text: payload(1120, `A4 user turn ${turn}`), resume: false })
              yield* runner.drain({ sessionID: state.id, force: false })
              tr.ended = now()
              previousEnd = tr.ended
              state.turn++
              state.plan.usageMode = undefined
            }
          }).pipe(Effect.withSpan("a4.session", { attributes: { "a4.session": state.id } })), { concurrency: "unbounded", discard: true }).pipe(
            Effect.timeoutOption(c.steps?.length ? (st.warmup + st.seconds + (c.drainSeconds ?? 60)) * 1000 : (st.warmup + st.seconds) * 1000))
          win.finishedAt = now()
          win.drained = Option.isSome(finished)
          // A window whose last turns ended before its end still ends at runEnd (the CPU figures are per window).
          if (win.drained && now() < runEnd) yield* Effect.sleep(runEnd - now() + 5)
          clearTimeout(startTimer); clearTimeout(endTimer)
          if (win.startAt === undefined) { win.startAt = now(); win.startMain = mainThreadCpuMs(); win.startCpu = processCpuMs(); win.startPlant = plantBusyMs }
          if (win.endAt === undefined) { win.endAt = now(); win.endMain = mainThreadCpuMs(); win.endCpu = processCpuMs(); win.endPlant = plantBusyMs }
          if (c.steps?.length && !win.drained) { win.stopped = "turns did not finish within drainSeconds; later windows skipped"; break }
        }
        if (plantTimer) clearInterval(plantTimer)
      }
      if (env.A4_PROFILE_MARKS === "1") ((out as Record<string, unknown>).profileMarks as unknown[]).push(a4ProfileMarker())
      native.close()
      const cpu = process.cpuUsage(startCPU)
      out.wallMs = now() - wallStart
      // D3 timer drain: the measured program ends here; the scope's close then runs the plugin teardown,
      // which drains ICM's own work. What is still in flight now is reported, not silently dropped.
      programEnd = now()
      ;(out as Record<string, unknown>).ownAtEnd = [...pendingOwn.values()].map((p) => ({ hook: p.hook, session: p.session, ageMs: Math.round(programEnd! - p.start) }))
      // Captured before the teardown, which disposes the indexes (members leave the pool).
      seedCensus.observe()
      out.cpu = { userMs: cpu.user / 1000, systemMs: cpu.system / 1000, perSecond: (cpu.user + cpu.system) / 1000 / (now() - wallStart) }
    }).pipe(Effect.scoped, Effect.provide(graph), Effect.withTracer(tracer), Effect.runPromise)
    // Profile runs are separate from timing runs: JSC's sampler adds overhead. Traces are aggregated
    // in-process into request windows (aligned by the marker spin) and only the summary is kept.
    if (env.A4_PROFILE === "1") {
      const r = (await profile(program, Number(env.A4_PROFILE_INTERVAL ?? 500))) as unknown as { stackTraces: { traces: { timestamp: number; frames: { name: string; sourceURL?: string; line: number }[] }[] } }
      profileTraces = r.stackTraces.traces
    } else await program()
    // D3 timer drain: the teardown has run (Effect.scoped closed the plugin layer). Anything ICM still had in
    // flight is waited for a bounded 30 s; what remains after that is reported as forced, not as completed.
    if (programEnd !== undefined) {
      const teardownMs = now() - programEnd, afterTeardown = [...pendingOwn.values()]
      const drainStart = now()
      const drained = await Promise.race([Promise.allSettled(afterTeardown.map((p) => p.done)).then(() => true), new Promise<false>((r) => setTimeout(() => r(false), 30_000))])
      ;(out as Record<string, unknown>).ownDrain = { outstandingAtEnd: ((out as Record<string, unknown>).ownAtEnd as unknown[]).length, teardownMs: Math.round(teardownMs),
        outstandingAfterTeardown: afterTeardown.length, drainedAfterTeardownMs: Math.round(now() - drainStart), forced: drained ? 0 : pendingOwn.size,
        normal: drained && pendingOwn.size === 0 }
    }
    // Review c747e685 S1: the same bounded drain for finishing seeds (detached G5 catch-ups), reported separately.
    if (programEnd !== undefined) {
      const r = await seedCensus.drain(30_000)
      ;(out as Record<string, unknown>).seedDrain = { supported: r.supported, observed: r.observed, outstandingAtEnd: r.outstandingAtStart,
        drainedMs: r.drainedMs, forced: r.forced, normal: r.normal }
    }
    ;(out as Record<string, unknown>).ownPlant = env.A4_OWN_PLANT ?? null
  } finally {
    if (probe) clearTimeout(probe)
    conversion.mockRestore()
    globalThis.fetch = originalFetch
  }
  const all = [...states.values()].flatMap((s) => s.samples)
  out.counters = counters
  out.network = network
  out.failures = failures
  out.sideRequests = sideRequests
  out.db = Object.fromEntries([...dbStats].sort((a, b) => b[1].ms - a[1].ms))
  out.spans = Object.fromEntries([...names].sort((a, b) => b[1].ms - a[1].ms))
  out.hooks = Object.fromEntries([...new Set(hookLog.map((h) => h.hook))].map((h) => [h, stats(hookLog.filter((x) => x.hook === h).map((x) => x.ms))]))
  ;(out as Record<string, unknown>).ownHooks = Object.fromEntries([...new Set(ownLog.map((h) => h.hook))].map((h) => [h, stats(ownLog.filter((x) => x.hook === h).map((x) => x.ms))]))
  ;(out as Record<string, unknown>).ownLog = ownLog
  out.owns = { stats: stats(ownsLog.map((o) => o.ms)), over50: ownsLog.filter((o) => o.ms > 50).length, n: ownsLog.length, answers: ownsLog.slice(0, 5), log: ownsLog }
out.tools = toolLog
  out.hookErrors = hookErrors
  out.eventLoop = stats(loop.map((l) => l.ms))
  // 100-session: the 20 ms drift series, so a window's stall can be read per rate step.
  ;(out as Record<string, unknown>).loopSeries = loop.map((l) => [Math.round(l.at), Math.round(l.ms)])
  out.memory = { peakRss: Math.max(0, ...memory.map((m) => m.rss)), final: process.memoryUsage(), heap: heapStats().heapSize, samples: memory.length,
    // 100-session: peaks of the row-index pool and recovery retention (every 20 ms tick), and the 0.5 s series.
    peaks, series: memory }
  out.samples = all.map((s) => ({ ...s, wall: s.ready !== undefined ? s.ready - s.start : null, latency: s.ready !== undefined && s.due !== undefined ? s.ready - s.due : null }))
  out.turns = [...states.values()].map((s) => ({ id: s.id, turns: s.turns.map((t) => ({ due: t.due, ms: (t.ended ?? now()) - t.start, kind: t.kind, window: t.window })) }))
  if (windowJobs.length) {
    const interval = Number(env.A4_PROFILE_INTERVAL ?? 500) / 1000
    const isIcm = (f: { sourceURL?: string }) => /a4[\\/]packet[\\/]/.test(f.sourceURL ?? "")
    const fname = (f: { name: string; sourceURL?: string; line: number }) => `${f.name || "(anon)"}@${(f.sourceURL ?? "?").split(/[\\/]/).pop()}:${f.line}`
    const topOf = (m: Map<string, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => [k, +v.toFixed(1)])
    ;(out as Record<string, unknown>).profileWindows = (await Promise.all(windowJobs)).map(({ startS, durS, begunMs, traces }) => {
      let total = 0, icm = 0
      const incl = new Map<string, number>(), inner = new Map<string, number>(), outer = new Map<string, number>(), self = new Map<string, number>(), coreIncl = new Map<string, number>()
      for (const t of traces) {
        if (!t.frames.length) continue
        total += interval
        const leaf = fname(t.frames[0]); self.set(leaf, (self.get(leaf) ?? 0) + interval)
        const icmFrames = t.frames.filter(isIcm), seen = new Set<string>()
        if (icmFrames.length) {
          icm += interval
          for (const f of icmFrames) { const k = fname(f); if (!seen.has(k)) { seen.add(k); incl.set(k, (incl.get(k) ?? 0) + interval) } }
          const k = fname(icmFrames[0]); inner.set(k, (inner.get(k) ?? 0) + interval)
          // The outermost two ICM frames name the entry point the work runs under (a hook, a job).
          const o = icmFrames.slice(-2).map(fname).join(" <- "); outer.set(o, (outer.get(o) ?? 0) + interval)
        } else for (const f of t.frames.slice(0, 6)) { const k = fname(f); if (!seen.has(k)) { seen.add(k); coreIncl.set(k, (coreIncl.get(k) ?? 0) + interval) } }
      }
      return { startS, durS, begunMs, traces: traces.length, sampledMs: +total.toFixed(1), icmMs: +icm.toFixed(1),
        icmInclusive: topOf(incl, 150), icmInnermost: topOf(inner, 60), icmOutermost: topOf(outer, 30), selfAll: topOf(self, 20), nonIcmNearLeaf: topOf(coreIncl, 20) }
    })
  }
  if (profileTraces) {
    const interval = Number(env.A4_PROFILE_INTERVAL ?? 500) / 1000 // ms per sample
    const marks = (out as Record<string, unknown>).profileMarks as { start: number }[] | undefined
    const markTs = profileTraces.filter((t) => t.frames.some((f) => f.name === "a4ProfileMarker")).map((t) => t.timestamp)
    const offset = marks?.length && markTs.length ? markTs[0] - marks[0].start / 1000 : NaN
    const alignErr = marks && marks.length > 1 && markTs.length ? (markTs.at(-1)! - offset) * 1000 - marks[1].start : NaN
    const isIcm = (f: { sourceURL?: string }) => /a4[\\/]packet[\\/]/.test(f.sourceURL ?? "")
    const fname = (f: { name: string; sourceURL?: string; line: number }) => `${f.name || "(anon)"}@${(f.sourceURL ?? "?").split(/[\\/]/).pop()}:${f.line}`
    const windows: Record<string, [number, number][]> = { cold: [], ordinary: [], phase: [], floor: [], live: [], postlive: [], manage: [],
      floorGap: [], manageGap: [], phaseGap: [], coldGap: [] }
    // S4: the parts of a request where no ICM hook is running (from the sample's timeline), so ICM
    // work that runs outside every hook timer (background jobs, after-hook continuations) is visible.
    const gapsOf = (s: Sample, end: number): [number, number][] => {
      const hooks = (s.timeline ?? []).filter(([name]) => /^(owner|plugin|dispatch)\./.test(name))
        .map(([, at, ms]) => [s.start + at, s.start + at + ms] as [number, number]).sort((a, b) => a[0] - b[0])
      const gaps: [number, number][] = []
      let cursor = s.start
      for (const [a, b] of hooks) { if (a > cursor) gaps.push([cursor, a]); cursor = Math.max(cursor, b) }
      if (end > cursor) gaps.push([cursor, end])
      return gaps
    }
    for (const st of states.values()) st.samples.forEach((s, i) => {
      if (s.ready === undefined) return
      const kind = String(s.kind)
      const state = i === 0 ? "cold" : s.icm["owner.floor"] ? "floor" : kind.endsWith(":withhold") ? "live" : kind.endsWith(":postlive") ? "postlive" : kind.endsWith(":manage") ? "manage" : kind.endsWith(":phase") ? "phase" : "ordinary"
      const end = state === "manage" && st.samples[i + 1] ? st.samples[i + 1].start : s.ready
      windows[state].push([s.start / 1000 + offset, end / 1000 + offset])
      if (windows[`${state}Gap`]) for (const [a, b] of gapsOf(s, end)) windows[`${state}Gap`].push([a / 1000 + offset, b / 1000 + offset])
    })
    const summary: Record<string, unknown> = { interval, traces: profileTraces.length, alignErrMs: alignErr }
    for (const [state, w] of Object.entries(windows)) {
      if (!w.length) continue
      w.sort((a, b) => a[0] - b[0])
      let total = 0, icm = 0
      const incl = new Map<string, number>(), inner = new Map<string, number>(), outer = new Map<string, number>(), self = new Map<string, number>(), coreIncl = new Map<string, number>()
      for (const t of profileTraces) {
        if (!w.some(([a, b]) => t.timestamp >= a && t.timestamp <= b)) continue
        if (!t.frames.length) continue
        total += interval
        const leaf = fname(t.frames[0])
        self.set(leaf, (self.get(leaf) ?? 0) + interval)
        const icmFrames = t.frames.filter(isIcm)
        const seen = new Set<string>()
        if (icmFrames.length) {
          icm += interval
          for (const f of icmFrames) { const k = fname(f); if (!seen.has(k)) { seen.add(k); incl.set(k, (incl.get(k) ?? 0) + interval) } }
          const k = fname(icmFrames[0]); inner.set(k, (inner.get(k) ?? 0) + interval)
          // The outermost two ICM frames name the entry point the work runs under (a hook, a job).
          const o = icmFrames.slice(-2).map(fname).join(" <- "); outer.set(o, (outer.get(o) ?? 0) + interval)
        } else for (const f of t.frames.slice(0, 6)) { const k = fname(f); if (!seen.has(k)) { seen.add(k); coreIncl.set(k, (coreIncl.get(k) ?? 0) + interval) } }
      }
      const topOf = (m: Map<string, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => [k, +v.toFixed(1)])
      summary[state] = { windows: w.length, wallMs: +w.reduce((a, [x, y]) => a + (y - x) * 1000, 0).toFixed(1), sampledMs: +total.toFixed(1), icmMs: +icm.toFixed(1),
        icmInclusive: topOf(incl, 150), icmInnermost: topOf(inner, 60), icmOutermost: topOf(outer, 30), selfAll: topOf(self, 20), nonIcmNearLeaf: topOf(coreIncl, 20) }
    }
    ;(out as Record<string, unknown>).profile = summary
  }
  out.instrument = { sha256: createHash("sha256").update(readFileSync(import.meta.filename)).digest("hex") }
  const file = path.join(root, `result-${runLabel}-${phase}-${arm}-${runID}.json`)
  writeFileSync(file, stringify(out, null, 1))
  console.log(`A4_RESULT ${file} requests=${counters.requests} failures=${failures.length} unexpected=${counters.unexpected}`)
  expect(network.length).toBe(0)
}, 6 * 3600 * 1000)
