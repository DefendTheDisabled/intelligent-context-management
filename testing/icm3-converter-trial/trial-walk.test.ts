// Author: Partner-Opus 2026-11-09T02:43-06:00
// M3d converter TRIAL, native tier (Sean's per-run real-data grant of 2026-11-09, relayed by the director). Runs inside
// an extracted Core's own test layer (pattern: testing/icm3-a6r/core/a6r-walk.test.ts), copied by run-trial.ps1 to
// <core>/packages/core/test/acf/context/converter-trial/. For copies of real v1 sessions (written by
// tests/instruments/icm3-converter-trial.ts sample): a pre-split v1 database built with Core's own fixture builder,
// Core's REAL V1 migration (CP-106 as landed), ICM's extractor script, `/icm import` dry run, apply and re-apply
// through Core's Command service with the real ICM packet active, then ONE model-free probe turn per session whose
// serialized request is compared with v1's own rendering (the oracle tier 1 computed with pin 92e6c4f4's loader).
// Every real byte stays under TRIAL_ROOT (inside the trial venue). result-native.json holds counts, codes, IDs and
// labels only; request bodies are never written.
import { expect, test } from "bun:test"
import { Database as NativeDatabase } from "bun:sqlite"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { V1Migration } from "@opencode/core/database/v1-migration"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { Command } from "@opencode/core/command"
import { Plugin } from "@opencode/core/plugin"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { Global } from "@opencode/util/global"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { makePluginRunnerTestLayer } from "../../../plugin/fixture"
import { location } from "../../../fixture/location"
import { model, outputs } from "../../../fixture/cache-hold"
import { V1Database } from "../../../fixture/v1-database"
import { V1History } from "../../../fixture/v1-history"
import { sseEvents } from "../../../../../ai/test/lib/sse"

const env = process.env
const VENUE = "C:\\ai-work\\testing\\_test-runs\\icm3-converter-trial"
const root = env.TRIAL_ROOT
const enabled = root !== undefined
const stringify = JSON.stringify
const CONTEXT = 1_000_000
const BUN = "C:\\ai-work\\testing\\runtime\\bun-1.4.2\\bun.exe"
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
type Check = { id: string; pass: boolean; detail?: unknown }

const sse = (input: { usage: number; id: string }) =>
  sseEvents(
    ...([
      { type: "message_start", message: { id: `msg_trial_${input.id}`, role: "assistant", type: "message", model: "claude-opus-5-5", content: [],
        usage: { input_tokens: Math.max(1, Math.round(input.usage)), output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `trial probe reply ${input.id}` } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 6 } },
      { type: "message_stop" },
    ] as Parameters<typeof sseEvents>),
  )
const messagesText = (body: any) => stringify(body.messages ?? [])
const labelsOf = (body: any) => [...messagesText(body).matchAll(/<icm-id>(msg\d+|b\d+)<\/icm-id>/g)].map((m) => m[1])

test.skipIf(!enabled)("ICM 3.x converter trial: native tier on real-session copies", async () => {
  if (!root || !/^C:\\ai-work\\testing\\_test-runs\\icm3-converter-trial\\native(-[a-z0-9]+)?$/i.test(root)) throw new Error("Unsafe TRIAL_ROOT")
  const marker = JSON.parse(readFileSync(path.join(VENUE, "test-root-owner.json"), "utf8"))
  expect(marker.owner_session).toBe("ses_e42603918fferTKxxLdkpItjV9")
  const filename = path.join(root, "trial.db")
  const projectDir = path.join(root, "project")
  for (const dir of [projectDir, path.join(root, "sidecars"), path.join(root, "packets")]) mkdirSync(dir, { recursive: true })
  const originalFetch = globalThis.fetch
  globalThis.fetch = Object.assign(() => Promise.reject(new Error("trial forbids network")), { preconnect: originalFetch.preconnect }) as typeof fetch

  const checks: Check[] = []
  const check = (id: string, pass: unknown, detail?: unknown) => { checks.push({ id, pass: !!pass, ...(detail === undefined ? {} : { detail }) }) }
  const out: Record<string, any> = { schema: "icm3-converter-trial-native-v1", core: env.TRIAL_CORE, bun: Bun.version, started: new Date().toISOString(), sessions: {} }
  const only = (env.TRIAL_SESSIONS ?? "").split(",").filter(Boolean)
  const names = readdirSync(path.join(VENUE, "copies")).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5))
    .filter((id) => !only.length || only.includes(id)).sort()
  const tier1 = JSON.parse(readFileSync(path.join(VENUE, "tier1.json"), "utf8"))
  const tier1Of = new Map<string, any>(tier1.sessions.map((s: any) => [s.session, s]))
  const packetModule = await import(pathToFileURL(path.join(env.TRIAL_PACKET!, "server.js")).href)
  const currency = await packetModule.loadClaudeUtokV5OpusCounter() as { count(text: string): number }

  // ---------- (1) pre-split v1 database: Core's builder for the session rows, then each copy's rows ----------
  type Meta = { id: string; parentID: string | null; agent: string | null; messages: number; parts: number; receipts: { id: string; lines: string[] }[]; promptLine: Record<string, string>; unlabelled: Set<string> }
  const meta = new Map<string, Meta>()
  const copies = new Map<string, any>()
  for (const id of names) {
    const copy = JSON.parse(readFileSync(path.join(VENUE, "copies", `${id}.json`), "utf8"))
    // Receipts (ignored-only user messages): their body lines, kept in memory only, for the leak search.
    const partsOf = new Map<string, any[]>()
    for (const p of copy.rows.part) (partsOf.get(p.message_id) ?? partsOf.set(p.message_id, []).get(p.message_id)!).push(JSON.parse(p.data))
    const receipts: Meta["receipts"] = []
    const promptLine: Record<string, string> = {}
    // v1's own label placement (canonical lib/message-ids.ts): an assistant message with tool parts carries its tag on
    // the LAST tool part's output, only when that part completed with string output, and is otherwise untagged; a
    // failed empty turn (error other than an abort, no text, no tools) is not model input at all. These rows had no
    // label in v1's request either, so their absence is parity, not loss.
    const unlabelled = new Set<string>()
    for (const m of copy.rows.message) {
      const data = JSON.parse(m.data), own = partsOf.get(m.id) ?? []
      if (data.role === "assistant") {
        const tools = own.filter((p) => p.type === "tool")
        const text = own.some((p) => p.type === "text" && String(p.text ?? "").length > 0)
        if (tools.length ? !(tools.at(-1).state?.status === "completed" && typeof tools.at(-1).state?.output === "string")
          : data.error !== undefined && data.error?.name !== "MessageAbortedError" && !text) unlabelled.add(m.id)
      }
      if (data.role !== "user") continue
      if (own.length && own.every((p) => p.type === "text" && p.ignored === true))
        receipts.push({ id: m.id, lines: own.map((p) => String(p.text ?? "")).join("\n\n").split("\n").map((l) => l.trim()).filter((l) => l.length >= 24) })
      else {
        const line = own.filter((p) => p.type === "text" && !p.ignored && !p.synthetic).map((p) => String(p.text ?? "")).join("\n").split("\n").map((l) => l.trim()).find((l) => l.length >= 24 && !/<\/?[a-z]/i.test(l))
        if (line) promptLine[m.id] = line
      }
    }
    meta.set(id, { id, parentID: copy.session.parentID, agent: copy.session.agent, messages: copy.rows.message.length, parts: copy.rows.part.length, receipts, promptLine, unlabelled })
    copies.set(id, null)
    writeFileSync(path.join(root, "sidecars", `${id}.json`), copy.sidecar ? copy.sidecar.text : "", { flag: "wx" })
  }
  const parents = [...new Set([...meta.values()].map((m) => m.parentID).filter((p): p is string => !!p && !meta.has(p)))]
  const sessionRow = (id: string, parentID: string | null, agent: string | null, title: string) =>
    V1History.session({ id, parent_id: parentID, agent, title, slug: id, directory: projectDir } as any)
  await V1Database.build(filename, projectDir, [
    ...parents.map((id) => ({ session: sessionRow(id, null, null, "Synthetic trial parent"), messages: [], parts: [] })),
    ...[...meta.values()].map((m) => ({ session: sessionRow(m.id, m.parentID, m.agent, "converter trial"), messages: [], parts: [] })),
  ] as any)
  {
    const v1 = new NativeDatabase(filename)
    const insertM = v1.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)")
    const insertP = v1.prepare("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)")
    for (const id of names) {
      const copy = JSON.parse(readFileSync(path.join(VENUE, "copies", `${id}.json`), "utf8"))
      v1.transaction(() => {
        for (const r of copy.rows.message) insertM.run(r.id, id, r.time_created, r.time_updated, r.data)
        for (const r of copy.rows.part) insertP.run(r.id, r.message_id, id, r.time_created, r.time_updated, r.data)
      })()
    }
    v1.close()
  }
  out.v1Database = { sessions: names.length, syntheticParents: parents.length }

  // ---------- (2) Core's real V1 migration, then a second run ----------
  const t0 = performance.now()
  const migration = await V1Database.run(filename, projectDir, V1Migration.run() as any)
  out.migration = { status: (migration as any)?.status, ms: Math.round(performance.now() - t0) }
  check("host.migration-completed", (migration as any)?.status === "completed", out.migration)
  const native = new NativeDatabase(filename)
  native.run("PRAGMA busy_timeout=5000")
  const rowsOf = (sid: string) => native.query("SELECT id, seq, type, data FROM session_message WHERE session_id=? ORDER BY seq").all(sid) as { id: string; seq: number; type: string; data: string }[]
  const noteRows = (sid: string) => rowsOf(sid).filter((r) => r.type === "synthetic" && JSON.parse(r.data)?.metadata?.acf?.userOnly === true)
  const counts = () => Object.fromEntries(names.map((id) => [id, rowsOf(id).length]))
  const afterFirst = counts()
  for (const id of names) {
    const t1 = tier1Of.get(id)
    const want = t1?.projection?.rows
    const notes = noteRows(id).length
    out.sessions[id] = { host: { rows: afterFirst[id], tier1Rows: want ?? null, notes, tier1Notes: t1?.projection?.notes ?? null } }
    check(`host.${id}.rows-as-projected`, typeof want === "number" && afterFirst[id] === want, out.sessions[id].host)
    check(`host.${id}.receipts-are-notes`, notes === (t1?.projection?.notes ?? -1) && notes === meta.get(id)!.receipts.length, { notes, receipts: meta.get(id)!.receipts.length })
  }
  native.close()
  const again = await V1Database.run(filename, projectDir, V1Migration.run() as any)
  const reopened = new NativeDatabase(filename)
  const afterSecond = Object.fromEntries(names.map((id) => [id, (reopened.query("SELECT count(*) n FROM session_message WHERE session_id=?").get(id) as any).n]))
  reopened.close()
  out.migrationAgain = { status: (again as any)?.status, unchanged: stringify(afterFirst) === stringify(afterSecond) }
  check("host.second-migration-run-changes-nothing", out.migrationAgain.unchanged && (again as any)?.status === "completed", out.migrationAgain)

  // ---------- (3) ICM's extractor on the migrated database, compared with tier 1's packet ----------
  const packets: Record<string, string> = {}
  for (const id of names) {
    const packet = path.join(root, "packets", `${id}.json`)
    const sidecarPath = path.join(root, "sidecars", `${id}.json`)
    const hasSidecar = readFileSync(sidecarPath, "utf8").length > 0
    const proc = Bun.spawn([BUN, "--no-env-file", path.join(env.TRIAL_ICM!, "scripts", "v2", "v1-import-extract.ts"),
      "--session", id, "--db", filename, ...(hasSidecar ? ["--sidecar", sidecarPath] : []), "--out", packet], { cwd: env.TRIAL_ICM!, stdout: "pipe", stderr: "pipe", env: process.env })
    await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    const code = await proc.exited
    const made = code === 0 && existsSync(packet)
    let equal: boolean | null = null
    if (made && existsSync(path.join(VENUE, "packets", `${id}.json`))) {
      const strip = (p: any) => ({ ...p, source: { ...p.source, icmVersion: undefined } })
      equal = stringify(strip(JSON.parse(readFileSync(packet, "utf8")))) === stringify(strip(JSON.parse(readFileSync(path.join(VENUE, "packets", `${id}.json`), "utf8"))))
    }
    out.sessions[id].extract = { code, made, equalsTier1: equal }
    check(`extract.${id}`, made, out.sessions[id].extract)
    if (equal !== null) check(`extract.${id}.equals-tier1-packet`, equal)
    if (made) packets[id] = packet
  }

  // ---------- (4) Core host with the real ICM packet, model-free provider ----------
  const requests: { sid: string; body: any; counted: number }[] = []
  const claude = { ...model("api", "claude-opus-5-5"), limit: { context: CONTEXT, output: 64000 }, notices: { default: "refuse" as const } }
  claude.model = claude.model.route.with({ endpoint: { baseURL: "http://127.0.0.1:1/trial/" } }).model({ provider: "anthropic", id: "claude-opus-5-5" })
  const http = Layer.succeed(HttpClient.HttpClient, HttpClient.make((request) => Effect.gen(function* () {
    const sid = request.headers["x-opencode-session-id"] ?? "?"
    if (request.body._tag !== "Uint8Array") return yield* Effect.die(new Error(`Unserialized ${request.body._tag}`))
    const text = new TextDecoder().decode(request.body.body)
    const body = JSON.parse(text)
    const counted = currency.count(text)
    requests.push({ sid, body, counted })
    return HttpClientResponse.fromWeb(request, new Response(sse({ usage: counted, id: `${requests.length}` }), { headers: { "content-type": "text/event-stream" } }))
  })))
  const xdg = path.join(root, "xdg")
  const global = Global.layerWith({ data: path.join(xdg, "data"), cache: path.join(xdg, "cache"), config: path.join(xdg, "config"),
    state: path.join(xdg, "state"), tmp: path.join(xdg, "tmp"), systemTmp: path.join(xdg, "tmp"), bin: path.join(xdg, "cache", "bin"),
    log: path.join(xdg, "data", "log"), repos: path.join(xdg, "data", "repos") })
  const ref = Location.Ref.make({ directory: AbsolutePath.make(projectDir) })
  const graph = makePluginRunnerTestLayer([
    Global.node.replace(global), Location.node.replace(Layer.succeed(Location.Service, location(ref))),
    Database.node.replace(Database.configured({ path: filename })),
    LayerNodePlatform.httpClient.replace(http), Snapshot.node.replace(Snapshot.noopLayer),
    ToolOutput.node.replace(outputs),
    SessionRunnerModel.node.replace(Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(claude as any) })),
  ])
  const db = new NativeDatabase(filename)
  db.run("PRAGMA busy_timeout=5000")
  const ctxRow = (sid: string) => {
    const row = db.query("SELECT revision, owner, enrolled_seq FROM _acf_context_session WHERE session_id=?").get(sid) as any
    if (!row) return null
    const commits = db.query("SELECT revision, author_kind FROM _acf_context_commit WHERE session_id=? ORDER BY revision").all(sid) as any[]
    const records = (db.query("SELECT count(*) n FROM _acf_context_record WHERE session_id=?").get(sid) as any).n
    return { owner: row.owner, enrolledSeq: row.enrolled_seq, commits: commits.map((c) => `${c.revision}:${c.author_kind}`), records }
  }
  const operator: { kind: string; data: any }[] = []

  try {
    await Effect.gen(function* () {
      const sessions = yield* Session.Service
      const owners = yield* ContextOwners.Service
      const plugins = yield* Plugin.Service
      const runner = yield* SessionRunner.Service
      const commands = yield* Command.Service
      yield* (yield* SessionCompaction.Service).transform((editor) => editor.configure({ auto: false, buffer: 20000 }))
      const agents = new Set([...meta.values()].map((m) => m.agent).filter((a): a is string => !!a))
      yield* (yield* Agent.Service).transform((editor) => {
        editor.update(Agent.defaultID, (agent) => { agent.mode = "primary"; agent.steps = 4 })
        for (const id of agents) editor.update(id as any, (agent) => { agent.mode = "all"; agent.steps = 4 })
      })
      const mod = yield* Effect.promise(() => import(pathToFileURL(path.join(env.TRIAL_PACKET!, "server.js")).href))
      const icm = mod.default as { id: string; setup(ctx: unknown): unknown }
      const observe = (ctx: Record<string, unknown>) => new Proxy(ctx, { get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver) as any
        if (key === "rpc" && value) return new Proxy(value, { get: (c, k, r) => k !== "register" ? Reflect.get(c, k, r)
          : async (...args: unknown[]) => {
            const registered = await (Reflect.get(c, k, r) as Function).apply(c, args)
            const events = new Proxy(registered.events, { get: (e, ek, er) => ek !== "emit" ? Reflect.get(e, ek, er)
              : async (kind: string, data: unknown) => { operator.push({ kind, data }); return (Reflect.get(e, ek, er) as Function).call(e, kind, data) } })
            return new Proxy(registered, { get: (o, ok, or) => ok === "events" ? events : Reflect.get(o, ok, or) }) } })
        return value
      } })
      const definition = PluginPromise.fromPromise({ ...icm, setup: (ctx: unknown) => icm.setup(observe(ctx as Record<string, unknown>)) } as never)
      yield* plugins.activate([{ id: definition.id, revision: "converter-trial", effect: definition.effect }])
      check("activation.owner-registered", owners.registered())

      const command = (sid: string, text: string) => Effect.gen(function* () {
        const from = operator.length
        const notesBefore = new Set(noteRowsLive(sid).map((n) => n.id))
        const result = yield* Effect.exit(commands.execute({ name: "icm", invocation: { sessionID: sid as any, prompt: { text }, delivery: "steer" } as any }))
        yield* Effect.promise(() => sleep(150))
        // ICM's report is a note (Q-AT) or an operator event; only its status word and residual codes are kept.
        const texts = [...operator.slice(from).filter((o) => o.data?.sessionID === sid).map((o) => String(o.data?.text ?? o.data?.message ?? "")),
          ...noteRowsLive(sid).filter((n) => !notesBefore.has(n.id)).map((n) => String(JSON.parse(n.data)?.text ?? ""))]
        const joined = texts.join("\n")
        const status = /\bAPPLIED\b/.test(joined) ? "APPLIED" : /\bDRY RUN\b/.test(joined) ? "DRY RUN" : /\bREFUSED\b/.test(joined) ? "REFUSED" : result._tag === "Failure" ? "FAILED" : "NONE"
        const refusal = /REFUSED \(([a-z0-9-]+)\)/.exec(joined)?.[1] ?? null
        const codes = [...new Set([...joined.matchAll(/\b(regions-not-placeable|reading-binding-not-carried|floor-summary-shown|receipt-[a-z]+|withholding-recomputed|best-effort-older-sidecar|dead-records)\b/g)].map((m) => m[1]))]
        return { exit: result._tag, status, refusal, codes }
      })
      const noteRowsLive = (sid: string) => (db.query("SELECT id, data FROM session_message WHERE session_id=? AND type='synthetic'").all(sid) as { id: string; data: string }[])
        .filter((r) => JSON.parse(r.data)?.metadata?.acf?.userOnly === true)

      for (const id of names) {
        const s = out.sessions[id]
        const m = meta.get(id)!
        const t1 = tier1Of.get(id)
        if (!packets[id]) { s.skipped = "no packet"; continue }
        const before = ctxRow(id)
        const dry = yield* command(id, `import ${packets[id]}`)
        s.dryRun = { ...dry, rowAfter: ctxRow(id) !== null }
        check(`import.${id}.dry-run-wrote-nothing`, before === null && ctxRow(id) === null, { before, dry: dry.status })
        const expected = (t1?.dryRun?.status === "dry-run") ? "DRY RUN" : "REFUSED"
        check(`import.${id}.dry-run-matches-tier1`, dry.status === expected && (expected === "DRY RUN" || dry.refusal === t1?.dryRun?.code), { dry, tier1: t1?.dryRun?.status, code: t1?.dryRun?.code })
        if (dry.status !== "DRY RUN") continue
        const applied = yield* command(id, `import --apply ${packets[id]}`)
        const row = ctxRow(id)
        s.apply = { ...applied, row: row && { owner: row.owner, commits: row.commits, records: row.records } }
        check(`import.${id}.applied-fresh-enrollment`, applied.status === "APPLIED" && row?.owner === "icm" && row.commits.length === 1 && row.commits[0].endsWith(":import"), s.apply)
        const again = yield* command(id, `import --apply ${packets[id]}`)
        s.reapply = { status: again.status, refusal: again.refusal, commitsUnchanged: stringify(ctxRow(id)?.commits) === stringify(row?.commits) }
        check(`import.${id}.re-import-refused-visibly`, again.status === "REFUSED" && again.refusal === "not-empty" && s.reapply.commitsUnchanged, s.reapply)

        // One model-free probe turn: the first serialized request after import, against v1's own rendering.
        const oracle = JSON.parse(readFileSync(path.join(VENUE, "oracle", `${id}.json`), "utf8"))
        const from = requests.length
        const result = yield* Effect.exit(Effect.gen(function* () {
          yield* sessions.prompt({ sessionID: id as any, text: "Converter trial probe: reply with one short sentence.", resume: false })
          yield* runner.drain({ sessionID: id as any, force: false })
        }))
        const mine = requests.slice(from).filter((r) => r.sid === id && (r.body.tools?.length ?? 0) > 0)
        const first = mine[0]
        s.probe = { exit: result._tag, requests: mine.length, counted: first?.counted ?? null, bytes: first ? stringify(first.body).length : null }
        if (!first) { check(`probe.${id}.request-sent`, false, s.probe); continue }
        const labels = labelsOf(first.body)
        const labelSet = new Set(labels)
        const omitted = new Set<string>(oracle.omittedMessageIds)
        const receiptIds = new Set(m.receipts.map((r) => r.id))
        const refs = oracle.refs as Record<string, string>
        const shownAll = Object.entries(refs).filter(([mid]) => !omitted.has(mid) && !receiptIds.has(mid)).map(([mid, l]) => ({ mid, l }))
        const shownWanted = shownAll.filter((x) => !m.unlabelled.has(x.mid))
        const missing = shownWanted.filter((x) => !labelSet.has(x.l))
        // The other direction: a row v1 left unlabelled must not gain a label in v2.
        const gained = shownAll.filter((x) => m.unlabelled.has(x.mid) && labelSet.has(x.l)).map((x) => x.mid)
        const omittedShown = Object.entries(refs).filter(([mid, l]) => omitted.has(mid) && labelSet.has(l)).map(([mid]) => mid)
        const receiptLabelled = Object.entries(refs).filter(([mid, l]) => receiptIds.has(mid) && labelSet.has(l)).map(([mid]) => mid)
        const wantBlocks = new Set<string>((oracle.activeBlockIds as number[]).map((b) => `b${b}`))
        const gotBlocks = new Set(labels.filter((l) => l.startsWith("b")))
        const blockDiff = [...[...wantBlocks].filter((b) => !gotBlocks.has(b)), ...[...gotBlocks].filter((b) => !wantBlocks.has(b))]
        const maxRef = Math.max(...Object.values(refs).map((l) => Number(l.slice(3))))
        const msgLabels = labels.filter((l) => l.startsWith("msg"))
        const newLabel = msgLabels.at(-1)
        const raw = stringify(first.body)
        const leaks = m.receipts.flatMap((r) => r.lines.filter((line) => raw.includes(stringify(line).slice(1, -1))).map(() => r.id))
        // Positive control for the leak search: a line of a SHOWN ordinary user prompt is in the request.
        const shownPrompt = [...shownWanted].reverse().map((x) => m.promptLine[x.mid]).find(Boolean)
        const control = shownPrompt ? raw.includes(stringify(shownPrompt).slice(1, -1)) : null
        // Missing labels, classified by the row's v2 type (no content).
        const typeOf = new Map(rowsOfLive(id).map((r) => [r.id, r.type]))
        const missingTypes: Record<string, number> = {}
        for (const x of missing) { const t = typeOf.get(x.mid) ?? "absent"; missingTypes[t] = (missingTypes[t] ?? 0) + 1 }
        s.presentation = { labels: labels.length, wanted: shownWanted.length, v1Unlabelled: shownAll.length - shownWanted.length, gained: gained.length, gainedIds: gained.slice(0, 10),
          missing: missing.length, missingTypes, missingIds: missing.slice(0, 10).map((x) => x.mid),
          omittedShown: omittedShown.length, omittedShownIds: omittedShown.slice(0, 10), receiptLabelled: receiptLabelled.length, blocksWanted: wantBlocks.size, blockDiff,
          newLabel, expectedNewLabel: `msg${String(maxRef + 1).padStart(4, "0")}`, receiptLeaks: leaks.length, leakControl: control }
        check(`probe.${id}.v1-labelled-rows-keep-their-labels`, missing.length === 0, { missing: missing.length, missingTypes })
        check(`probe.${id}.v1-unlabelled-rows-stay-unlabelled`, gained.length === 0, { gained: gained.length, v1Unlabelled: shownAll.length - shownWanted.length })
        check(`probe.${id}.v1-omitted-rows-absent`, omittedShown.length === 0, { omittedShown: omittedShown.length })
        check(`probe.${id}.active-blocks-equal-v1`, blockDiff.length === 0, { blockDiff })
        check(`probe.${id}.receipts-unlabelled-and-never-model-input`, receiptLabelled.length === 0 && leaks.length === 0 && control !== false, { receiptLabelled: receiptLabelled.length, leaks: leaks.length, control })
        check(`probe.${id}.first-new-row-is-v1-last-plus-one`, newLabel === s.presentation.expectedNewLabel, { newLabel, expected: s.presentation.expectedNewLabel })
      }
    }).pipe(Effect.scoped, Effect.provide(graph as any), Effect.runPromise)
  } catch (error) {
    // The class name only in the kept result; the stack goes to a file inside TRIAL_ROOT, deleted at cleanup.
    check("walk.completed-without-throw", false, { error: (error as Error)?.name ?? typeof error })
    writeFileSync(path.join(root, "walk-error.txt"), String((error as Error)?.stack ?? error))
  } finally {
    globalThis.fetch = originalFetch
  }
  function rowsOfLive(sid: string) { return db.query("SELECT id, type FROM session_message WHERE session_id=?").all(sid) as { id: string; type: string }[] }
  db.close()
  out.operatorKinds = operator.reduce((acc: Record<string, number>, o) => ((acc[o.kind] = (acc[o.kind] ?? 0) + 1), acc), {})
  out.checks = checks
  out.failed = checks.filter((c) => !c.pass).map((c) => c.id)
  out.finished = new Date().toISOString()
  writeFileSync(path.join(root, "result-native.json"), stringify(out, null, 1))
  expect(out.failed).toEqual([])
}, 3_600_000)
