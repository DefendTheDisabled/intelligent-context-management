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
    m.coreNonIcm = m.wall - m.icmHooks
    // D3 timer fix: ICM's own promises to settlement (present on results from harness a27d1f26+1 on).
    // icmOwn sums the owner hooks and ICM's own context callback; continuation is ICM work in an owner
    // hook that ran on after Core stopped waiting for it.
    if (s.own) {
      for (const [k, v] of Object.entries(s.own)) m[`own.${k}`] = v as number
      m.icmOwn = ["preRender", "project", "floor", "prepared", "session.context"].reduce((a, k) => a + ((s.own as any)[k] ?? 0), 0)
      m.continuation = ["preRender", "project", "floor", "prepared"].reduce((a, k) => a + Math.max(0, ((s.own as any)[k] ?? 0) - (icm[`owner.${k}`] ?? 0)), 0)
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
    ;(meta[label] as unknown[]).push({ file, runID: j.runID, failures: (j.failures ?? []).length, warnings: j.warnings ?? null, cpu: j.cpu ?? null, wallMs: j.wallMs })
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
const show = ["icmHooks", "icmOwn", "continuation", "own.preRender", "icm", "transform", "owner.preRender", "plugin.icm.context", "owner.project", "owner.floor", "owner.prepared", "wall", "loadInclusive", "presentation", "coreConversion", "preparationInclusive", "serialization", "settleStaleTools", "bytes", "tool.compress", "tool.execute-management"]
for (const [label, states] of Object.entries(out)) {
  console.log(`\n### ${label}`)
  for (const [state, ms] of Object.entries(states)) {
    const cells = show.filter((k) => ms[k] && (ms[k].max ?? 0) > 0).map((k) => `${k}=${f(ms[k].p50)}/${f(ms[k].p95)}${k === "bytes" ? "" : ""}`)
    console.log(`${state} n=${Object.values(ms)[0]?.n}: ${cells.join("  ")}`)
  }
  for (const v of variance[label] as any[]) console.log(`  run ${v.run}: ${v.key} p50/p95 ${f(v.ordinary.p50)}/${f(v.ordinary.p95)} wall ${f(v.wall.p50)}/${f(v.wall.p95)}`)
}
