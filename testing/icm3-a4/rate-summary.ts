// Author: Partner-Opus 2026-11-07T12:05-06:00
// 100-session summary: per window (rate step) offered vs completed requests a second, due-to-ready tails,
// main-thread busy fraction (GetThreadTimes) against process CPU (all threads), event-loop drift and RSS;
// the row-index pool and recovery-retention peaks; per turn kind (mix arms); and, for ICM arms, counts of
// ICM's own debug lines in the run's XDG (index builds, evictions, declines by reason, retained and refused
// recovery reads, floors and their recovery qualification).
// Usage: bun rate-summary.ts label=<result.json> [label=<result.json> ...] [--xdg <root>]
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs"
import path from "node:path"

const args = process.argv.slice(2)
const xdgRoot = args.includes("--xdg") ? args[args.indexOf("--xdg") + 1] : "C:\\ai-work\\testing\\_test-runs\\icm3-a4-main"
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN }
const f0 = (n: number) => Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : "-"
const f2 = (n: number) => Number.isFinite(n) ? n.toFixed(2) : "-"
const mb = (n: number) => Number.isFinite(n) ? `${(n / 1048576).toFixed(1)} MiB` : "-"

function walk(dir: string, out: string[] = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) { const p = path.join(dir, name); if (statSync(p).isDirectory()) walk(p, out); else if (name.endsWith(".log")) out.push(p) }
  return out
}
const patterns: [string, RegExp][] = [
  ["index built", /ICM row index built/], ["index evicted", /ICM row index evicted/], ["index dropped", /ICM row index dropped/],
  ["index thrash hold", /ICM row index thrash hold/], ["index declined (full read)", /ICM row index declined; this action takes the full read/],
  ["recovery read retained", /ICM recovery candidate retained/],
  ["recovery read refused: ceiling", /recovery candidate not retained; the process retention ceiling/],
  ["recovery read refused: per-read cap", /recovery candidate not retained; its read is over the per-read cap/],
  ["recovery qualified from the floor", /withholding recovery qualified from the floor's own commit/],
  ["recovery not qualified (ordinary recovery)", /withholding recovery not qualified from the floor's own commit/],
  ["floor planned", /ICM floor planned/], ["overflow phase entered", /Overflow phase entered/], ["management cycle entered", /Management cycle entered/],
]

for (const arg of args.filter((a) => a.includes("="))) {
  const [label, file] = arg.split(/=(.*)/s)
  const j = JSON.parse(readFileSync(file, "utf8"))
  console.log(`\n### ${label}  (${j.arm}, ${j.label})`)
  console.log(`limits ${JSON.stringify(j.limits ?? null)}  prewarm ${f0(j.prewarmMs)} ms  wall ${f0(j.wallMs)} ms  CPU ${f2(j.cpu?.perSecond)} s/s  peak RSS ${mb(j.memory?.peakRss)}  mainPlant ${j.mainPlant ?? "none"}`)
  const pk = j.memory?.peaks ?? {}, rw = j.retention ?? {}
  console.log(`pool peak (20 ms tick) ${mb(pk.pool)}; retention peak (exact) ${mb(rw.peak)} over ${rw.reservations ?? 0} reservations, ceiling ${mb(rw.ceilingBytes)}`)
  const samples: any[] = j.samples ?? []
  const turnKind = new Map<string, any[]>((j.turns ?? []).map((t: any) => [t.id, t.turns]))
  const loopSeries: [number, number][] = j.loopSeries ?? []
  const series: any[] = j.memory?.series ?? []
  for (const w of j.windows ?? []) {
    const secs = (w.absEnd - w.absStart) / 1000
    const due = samples.filter((s) => s.due !== undefined && s.due >= w.absStart && s.due < w.absEnd)
    const lat = due.filter((s) => s.latency !== null && s.latency !== undefined).map((s) => s.latency)
    const done = samples.filter((s) => s.ready !== undefined && s.ready >= w.absStart && s.ready < w.absEnd)
    const elapsed = (w.endAt ?? NaN) - (w.startAt ?? NaN)
    const main = (w.endMain - w.startMain) / elapsed, cpu = (w.endCpu - w.startCpu) / elapsed, plant = ((w.endPlant ?? 0) - (w.startPlant ?? 0)) / elapsed
    const drift = loopSeries.filter(([at]) => at >= w.absStart && at < w.absEnd).map(([, ms]) => ms)
    // Blocked fraction: the 20 ms probe's summed lateness over the window. It brackets main-thread CPU from the other side:
    // CPU misses time blocked in synchronous I/O; lateness misses many short tasks that each fit between ticks.
    const blocked = drift.reduce((a, b) => a + b, 0) / ((w.absEnd - w.absStart) || NaN)
    const rss = series.filter((m) => m.at >= w.absStart && m.at < w.absEnd).map((m) => m.rss)
    console.log(`window ${w.window}: offered ${f2(w.offeredPerSecond)}/s (due ${f2(due.length / secs)}/s), completed ${f2(done.length / secs)}/s; ` +
      `due->ready p50/p95/p99 ${f0(pct(lat, 0.5))}/${f0(pct(lat, 0.95))}/${f0(pct(lat, 0.99))} ms, unfinished ${due.length - lat.length}; ` +
      `main thread busy ${f2(main)}${plant > 0 ? ` (planted busy ${f2(plant)})` : ""}, process CPU ${f2(cpu)} s/s; loop blocked ${f2(blocked)}; drift p95/max ${f0(pct(drift, 0.95))}/${f0(Math.max(0, ...drift))} ms; ` +
      `RSS max ${mb(Math.max(0, ...rss))}${w.stopped ? `; NOT DRAINED (${w.stopped})` : ""}`)
    const kinds = new Map<string, number[]>()
    for (const s of due) {
      const kind = turnKind.get(s.session)?.[s.turn]?.kind ?? "?"
      if (s.latency !== null && s.latency !== undefined) (kinds.get(kind) ?? kinds.set(kind, []).get(kind)!).push(s.latency)
    }
    if (kinds.size > 1 || !kinds.has("ordinary")) console.log("  by turn kind: " + [...kinds].map(([k, xs]) => `${k} n=${xs.length} p50/p95 ${f0(pct(xs, 0.5))}/${f0(pct(xs, 0.95))}`).join("; "))
  }
  if (j.arm === "icm") {
    const files = walk(path.join(xdgRoot, `xdg-${j.label}`, "config", "opencode", "logs", "icm", "daily"))
    const counts = new Map<string, number>(), reasons = new Map<string, number>(), notQualified = new Map<string, number>()
    for (const file of files) for (const line of readFileSync(file, "utf8").split("\n")) {
      for (const [name, re] of patterns) if (re.test(line)) counts.set(name, (counts.get(name) ?? 0) + 1)
      if (/declined; this action takes the full read/.test(line)) { const r = /reason=(\S+)/.exec(line)?.[1] ?? "?"; reasons.set(r, (reasons.get(r) ?? 0) + 1) }
      if (/not qualified from the floor's own commit/.test(line)) { const r = /reason=([^|]+?)(\s+\w+=|$)/.exec(line)?.[1]?.trim() ?? "?"; notQualified.set(r, (notQualified.get(r) ?? 0) + 1) }
    }
    console.log(`ICM debug lines (${files.length} session logs): ` + patterns.map(([n]) => `${n} ${counts.get(n) ?? 0}`).join("; "))
    if (reasons.size) console.log("  index declines by reason: " + [...reasons].map(([r, n]) => `${r} ${n}`).join(", "))
    if (notQualified.size) console.log("  recovery not qualified by reason: " + [...notQualified].map(([r, n]) => `${r} ${n}`).join(", "))
  }
}
