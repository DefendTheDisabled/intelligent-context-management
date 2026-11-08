// Author: Partner-Opus 2026-11-06T05:00-06:00
// A4 summarizer: per-state statistics for v2 harness results (icm/noop/stock) and v1 driver results.
// Usage: bun run summarize.ts <group-label>=<result.json>[,<result.json>...] ...  [--json out.json]
// States: cold (first measured request), ordinary (warm), floor (request whose floor fired),
// live (live-withholding requests after the floor), manage (management turn). Test-only.
import { readFileSync, writeFileSync } from "node:fs"

type Stat = { n: number; p50: number | null; p95: number | null; max: number | null; mean: number | null }
const stats = (input: number[]): Stat => {
  const xs = input.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  const at = (p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.ceil(xs.length * p) - 1)] : null)
  return { n: xs.length, p50: at(0.5), p95: at(0.95), max: xs.at(-1) ?? null, mean: xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null }
}
const ICM_HOOKS = ["owner.preRender", "plugin.icm.context", "owner.project", "owner.floor", "owner.prepared"]
type Row = { state: string; metrics: Record<string, number>; run: string }

const v2Rows = (file: string, j: any): Row[] => {
  const rows: Row[] = []
  const samples = (j.samples ?? []) as any[]
  const bySession = new Map<string, any[]>()
  for (const s of samples) { const list = bySession.get(s.session) ?? []; list.push(s); bySession.set(s.session, list) }
  for (const list of bySession.values()) list.forEach((s, i) => {
    const icm = s.icm ?? {}
    const m: Record<string, number> = {}
    m.wall = (s.ready ?? NaN) - s.start
    m.icmHooks = ICM_HOOKS.reduce((a, k) => a + (icm[k] ?? 0), 0)
    for (const k of ICM_HOOKS) m[k] = icm[k] ?? 0
    m["plugin.icm.text.completed"] = icm["plugin.icm.text.completed"] ?? icm["dispatch.text.completed"] ?? 0
    m["dispatch.context"] = icm["dispatch.context"] ?? 0
    for (const [k, v] of Object.entries(s.phases ?? {})) m[k] = v as number
    for (const [k, v] of Object.entries(s.counts ?? {})) if (k.startsWith("db") ) m[`n.${k}`] = v as number
    m.bytes = s.bytes ?? NaN
    // D3 timer fix: ICM's own promises to settlement (harness a27d1f26+1 on). These are INCLUSIVE ELAPSED times,
    // not exclusive CPU, and they can overlap (a continuation runs beside Core's later work and ICM's next hook),
    // so they are never summed (D3 recheck 74e59741 section 4). The combined figure, icmOwnSpan, is the UNION of
    // the request's own-promise intervals from its timeline: the elapsed time during which any ICM own promise was
    // pending. cont.<hook> is the same call's own time past Core's wait (an elapsed difference, not CPU).
    if (s.own) {
      for (const [k, v] of Object.entries(s.own)) m[`own.${k}`] = v as number
      for (const k of ["preRender", "project", "floor", "prepared"]) m[`cont.${k}`] = Math.max(0, ((s.own as any)[k] ?? 0) - (icm[`owner.${k}`] ?? 0))
      const intervals = ((s.timeline ?? []) as [string, number, number][]).filter(([name]) => String(name).startsWith("own."))
        .map(([, at, ms]) => [at, at + ms] as const).sort((a, b) => a[0] - b[0])
      let span = 0, end = -Infinity
      for (const [from, to] of intervals) { if (from > end) { span += to - from; end = to } else if (to > end) { span += to - end; end = to } }
      m.icmOwnSpan = intervals.length ? span : NaN
    }
    // D3 heap probe (A4_HEAP_PROBE): heap after a full GC when ICM's context callback returned (a management
    // render's retained read held) and at the provider (released by prepared), and the pool's accounted bytes.
    if (s.heap?.context && s.heap?.ready) {
      m["heap.context"] = s.heap.context.heap; m["heap.ready"] = s.heap.ready.heap
      m["heap.heldMinusReleased"] = s.heap.context.heap - s.heap.ready.heap
      m["pool.context"] = s.heap.context.poolUsed; m["pool.ready"] = s.heap.ready.poolUsed
    }
    const kind = String(s.kind ?? "")
    const state = i === 0 ? "cold" : icm["owner.floor"] ? "floor" : kind.endsWith(":withhold") ? "live" : kind.endsWith(":postlive") ? "postlive" : kind.endsWith(":manage") ? "manage" : kind.endsWith(":phase") ? "phase" : "ordinary"
    rows.push({ state, metrics: m, run: j.runID ?? file })
  })
  return rows
}
const v1Rows = (file: string, j: any): Row[] => {
  const measured = (j.samples ?? []).filter((s: any) => s.phase === "measure")
  return measured.map((s: any, i: number) => {
    const m: Record<string, number> = { ...s.ms, bytes: s.bytes, storedBytes: s.storedBytes }
    const kind = String(s.kind ?? "")
    // v1's floor is its transform's own overflow handling on the withhold request: the first withhold sample.
    const firstWithhold = measured.findIndex((x: any) => String(x.kind).endsWith(":withhold"))
    const state = i === 0 ? "cold" : i === firstWithhold + 1 && firstWithhold >= 0 ? "floor" : kind.endsWith(":withhold") ? "live" : kind.endsWith(":postlive") ? "postlive" : kind.endsWith(":manage") ? "manage" : kind.endsWith(":phase") ? "phase" : "ordinary"
    return { state, metrics: m, run: j.runID ?? file }
  })
}

/** D3 timer completeness (recheck 74e59741 section 4): own-promise totals are complete only when the run drained
 * normally (nothing ICM started was still pending after the teardown drain) and did not time out or stop early.
 * Otherwise they are INCOMPLETE and reported as such, never as completed work. v1 results have no own timer. */
function ownCompleteness(j: any): { complete: boolean; reasons: string[] } | null {
  if (j.samples?.[0]?.ms || j.samples?.[0]?.phase) return null
  const reasons: string[] = []
  const drain = j.ownDrain
  if (!drain) reasons.push("no drain record (pre-timer harness or the run ended before its teardown)")
  else {
    if (!drain.normal) reasons.push(`drain not completed: ${drain.forced} own promise(s) still pending ${drain.drainedAfterTeardownMs} ms after teardown`)
    if (drain.forced > 0 && drain.normal) reasons.push(`${drain.forced} forced`)
  }
  for (const f of j.failures ?? []) if (/time(d)?[ -]?out|timeout/i.test(String(f))) { reasons.push(`timeout: ${String(f).slice(0, 120)}`); break }
  if (j.stopped) reasons.push(`stopped early: ${j.stopped}`)
  // Review c747e685 S1: finishing G5 seeds are detached promises; a run whose seeds did not settle has open seed work.
  const seeds = j.seedDrain
  if (seeds && !seeds.normal) reasons.push(`seed drain not completed: ${seeds.forced} finishing seed(s) still pending ${seeds.drainedMs} ms after the program`)
  return { complete: reasons.length === 0, reasons }
}
const args = process.argv.slice(2)
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : undefined
const groups: Record<string, Row[]> = {}
const meta: Record<string, unknown> = {}
for (const arg of args) {
  if (!arg.includes("=") || arg.startsWith("--")) continue
  const [label, list] = arg.split("=")
  groups[label] = []
  for (const file of list.split(",")) {
    const j = JSON.parse(readFileSync(file, "utf8"))
    const rows = j.samples?.[0]?.ms || j.samples?.[0]?.phase ? v1Rows(file, j) : v2Rows(file, j)
    groups[label].push(...rows)
    ;(meta[label] ??= []) as unknown[]
    ;(meta[label] as unknown[]).push({ file, runID: j.runID, failures: (j.failures ?? []).length, warnings: j.warnings ?? null, cpu: j.cpu ?? null, wallMs: j.wallMs,
      ownComplete: ownCompleteness(j) })
  }
}
const out: Record<string, Record<string, Record<string, Stat>>> = {}
for (const [label, rows] of Object.entries(groups)) {
  out[label] = {}
  for (const state of ["cold", "ordinary", "phase", "floor", "live", "postlive", "manage"]) {
    const sel = rows.filter((r) => r.state === state)
    if (!sel.length) continue
    const keys = new Set(sel.flatMap((r) => Object.keys(r.metrics)))
    out[label][state] = Object.fromEntries([...keys].sort().map((k) => [k, stats(sel.map((r) => r.metrics[k] ?? 0))]))
  }
}
// Per-run ordinary p50/p95 of the headline metric, for run-to-run variance.
const variance: Record<string, unknown[]> = {}
for (const [label, rows] of Object.entries(groups)) {
  const runs = [...new Set(rows.map((r) => r.run))]
  variance[label] = runs.map((run) => {
    const sel = rows.filter((r) => r.run === run && r.state === "ordinary")
    const key = sel[0]?.metrics.icmHooks !== undefined ? "icmHooks" : "icm"
    return { run, key, ordinary: stats(sel.map((r) => r.metrics[key])), wall: stats(sel.map((r) => r.metrics.wall ?? NaN)) }
  })
}
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ meta, out, variance }, null, 1))
const f = (x: number | null) => (x === null ? "-" : x >= 100 ? x.toFixed(0) : x.toFixed(1))
const show = ["icmHooks", "icmOwnSpan", "cont.preRender", "own.preRender", "icm", "transform", "owner.preRender", "plugin.icm.context", "owner.project", "owner.floor", "owner.prepared", "wall", "loadInclusive", "presentation", "coreConversion", "preparationInclusive", "serialization", "settleStaleTools", "bytes", "tool.compress", "tool.execute-management", "heap.heldMinusReleased", "pool.context"]
for (const [label, states] of Object.entries(out)) {
  console.log(`\n### ${label}`)
  const own = (meta[label] as any[]).map((m) => m.ownComplete).filter(Boolean)
  const bad = own.filter((o) => !o.complete)
  if (own.length) console.log(bad.length ? `own-promise totals: INCOMPLETE in ${bad.length} of ${own.length} run(s): ${bad.flatMap((o) => o.reasons).join("; ")} (icmOwnSpan, own.* and cont.* for this label are lower bounds)`
    : `own-promise totals: complete (${own.length} run(s) drained normally)`)
  for (const [state, ms] of Object.entries(states)) {
    const cells = show.filter((k) => ms[k] && (ms[k].max ?? 0) > 0).map((k) => `${k}=${f(ms[k].p50)}/${f(ms[k].p95)}${k === "bytes" ? "" : ""}`)
    console.log(`${state} n=${Object.values(ms)[0]?.n}: ${cells.join("  ")}`)
  }
  for (const v of variance[label] as any[]) console.log(`  run ${v.run}: ${v.key} p50/p95 ${f(v.ordinary.p50)}/${f(v.ordinary.p95)} wall ${f(v.wall.p50)}/${f(v.wall.p95)}`)
}
