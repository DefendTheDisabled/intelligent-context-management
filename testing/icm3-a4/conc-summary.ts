// Author: Partner-Opus 2026-11-06T05:30-06:00
// A4 concurrency summary: one or more harness results (one per process) of a concurrent scenario.
// Window = [warmup, warmup+seconds] of each process. Cold = each session's first sample.
// Usage: bun run conc-summary.ts <label>=<result.json>[,<result.json>...] [--logs <dir>]   Test-only.
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"

const stats = (input: number[]) => {
  const xs = input.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  const at = (p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.ceil(xs.length * p) - 1)] : NaN)
  return { n: xs.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: xs.at(-1) ?? NaN, mean: xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN }
}
const f = (x: number) => (!Number.isFinite(x) ? "-" : x >= 100 ? x.toFixed(0) : x.toFixed(1))
const fs = (s: ReturnType<typeof stats>) => `${f(s.p50)}/${f(s.p95)}/${f(s.p99)}/${f(s.max)} (n=${s.n})`
const HOOKS = ["owner.preRender", "plugin.icm.context", "owner.project", "owner.floor", "owner.prepared"]
const args = process.argv.slice(2)
const logs = args.includes("--logs") ? args[args.indexOf("--logs") + 1] : undefined
for (const arg of args) {
  if (!arg.includes("=") || arg.startsWith("--")) continue
  const [label, list] = arg.split("=")
  const files = list.split(",")
  const all: any[] = []
  const warm: any[] = []
  const cold: any[] = []
  let ready = 0, started = 0, unfinished = 0, seconds = 0, cpu = 0, rss = 0, loopMax = 0, ownsN = 0, ownsOver = 0, ownsMax = 0, requests = 0
  const loops: number[] = []
  const owns: number[] = []
  const warnings: Record<string, number> = {}
  const loopP99: number[] = [], loopP95: number[] = []
  let hookErrors = 0
  const errorKinds: Record<string, number> = {}
  for (const file of files) {
    const j = JSON.parse(readFileSync(file, "utf8"))
    const w = j.window
    seconds = Math.max(seconds, (w.end - w.start) / 1000)
    cpu += j.cpu.perSecond
    rss += j.memory.peakRss
    requests += j.counters.requests
    loopMax = Math.max(loopMax, j.eventLoop.max ?? 0)
    loopP99.push(j.eventLoop.p99 ?? NaN); loopP95.push(j.eventLoop.p95 ?? NaN); hookErrors += (j.hookErrors ?? []).length
    for (const e of j.hookErrors ?? []) { const k = `${e.hook}: ${String(e.message).slice(0, 80)}`; errorKinds[k] = (errorKinds[k] ?? 0) + 1 }
    ownsN += j.owns.n; ownsOver += j.owns.over50; ownsMax = Math.max(ownsMax, j.owns.stats.max ?? 0)
    for (const o of j.owns.log ?? []) owns.push(o.ms)
    const bySession = new Map<string, any[]>()
    for (const s of j.samples) { const l = bySession.get(s.session) ?? []; l.push(s); bySession.set(s.session, l) }
    // Each process's clock is its own performance.now(); its window is [absStart, absEnd] on that clock.
    const inWindow = (s: any) => s.due !== undefined && s.due >= w.absStart && s.due <= w.absEnd
    for (const l of bySession.values()) l.forEach((s, i) => {
      s.icmHooks = HOOKS.reduce((a, k) => a + (s.icm?.[k] ?? 0), 0)
      s.inWindow = inWindow(s)
      all.push(s)
      if (i === 0) cold.push(s)
      else if (s.inWindow) warm.push(s)
    })
    ready += j.samples.filter((s: any) => s.ready !== undefined && s.ready >= w.absStart && s.ready <= w.absEnd).length
    started += j.samples.filter((s: any) => s.due !== undefined && s.due >= w.absStart && s.due <= w.absEnd).length
    unfinished += j.samples.filter((s: any) => s.ready === undefined || s.ready === null).length
    if (logs) {
      const stem = path.basename(file).replace(/^result-/, "").replace(/\.json$/, "")
      for (const name of readdirSync(logs).filter((n) => n.startsWith(stem) && n.endsWith(".stdout.log"))) {
        const t = readFileSync(path.join(logs, name), "utf8")
        for (const m of t.matchAll(/context-owner hook (failed|over budget|unavailable) \{\s*sessionID: "[^"]+",\s*owner: "\w+",\s*hook: "(\w+)"/g))
          warnings[`${m[2]} ${m[1]}`] = (warnings[`${m[2]} ${m[1]}`] ?? 0) + 1
      }
    }
  }
  const lat = (xs: any[]) => stats(xs.map((s) => s.latency ?? NaN))
  console.log(`\n### ${label} (${files.length} process${files.length > 1 ? "es" : ""})`)
  console.log(`requests=${requests} due-in-window=${started} ready-in-window=${ready} unfinished=${unfinished} (${f(ready / seconds)}/s over ${seconds}s) CPU=${f(cpu)} s/s peakRSS(sum)=${f(rss / 1073741824)} GiB loop-max=${f(loopMax)} ms`)
  console.log(`latency due→ready p50/p95/p99/max ms: warm(in window) ${fs(lat(warm))}; cold ${fs(lat(cold))}`)
  console.log(`wall prepare→ready: warm ${fs(stats(warm.map((s) => s.wall ?? NaN)))}; cold ${fs(stats(cold.map((s) => s.wall ?? NaN)))}`)
  console.log(`ICM hooks per request: warm ${fs(stats(warm.map((s) => s.icmHooks)))}; cold ${fs(stats(cold.map((s) => s.icmHooks)))}`)
  for (const k of HOOKS) console.log(`  ${k}: warm ${fs(stats(warm.map((s) => s.icm?.[k] ?? 0)))}; cold ${fs(stats(cold.map((s) => s.icm?.[k] ?? 0)))}`)
  for (const k of ["loadInclusive", "presentation", "coreConversion", "preparationInclusive", "serialization", "settleStaleTools"])
    console.log(`  ${k}: warm ${fs(stats(warm.map((s) => s.phases?.[k] ?? NaN)))}`)
  console.log(`owns n=${ownsN} >50ms=${ownsOver} max=${f(ownsMax)} p50/p95/p99 ${fs(stats(owns))}`)
  if (logs) console.log(`Core hook warnings: ${JSON.stringify(warnings)}`)
  console.log(`event-loop drift p95 per process: ${loopP95.map(f).join(',')}; p99: ${loopP99.map(f).join(',')}; hook throws=${hookErrors} ${JSON.stringify(errorKinds)}`)
  for (const k of ["db.host", "db.owner.preRender", "db.plugin.icm.context", "db.owner.project", "db.owner.prepared"]) console.log(`  ${k} ms/request: warm ${fs(stats(warm.map((s) => s.phases?.[k] ?? 0)))}`)
}
