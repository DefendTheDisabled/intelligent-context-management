// Author: Partner-Opus 2026-11-06T23:35-06:00
// ordpath2 Phase 1: per-run CPU split (main JS thread vs other threads) over the measure window, plus the
// window's GC log totals. Usage: bun run threads-gc.ts <label>=<resultStem>[,...]   Test-only.
// <resultStem> is "<root>\results\<label>-measure-<arm>-<runid>" (the .threads.ndjson / .stderr.log share it);
// the result JSON is "<root>\result-<label>-measure-<arm>-<runid>.json".
import { readFileSync, existsSync } from "node:fs"
import path from "node:path"

type Sample = { t: number; total: number; threads: Record<string, number> }
for (const arg of process.argv.slice(2)) {
  const [label, stem] = arg.split("=")
  const base = path.basename(stem)
  const resultFile = path.join(path.dirname(path.dirname(stem)), `result-${base}.json`)
  const r = JSON.parse(readFileSync(resultFile, "utf8"))
  const { start, end } = r.wallClock as { start: number; end: number }
  const reqs = (r.samples as { ready?: number; start: number }[]).filter((s) => s.ready !== undefined && s.ready !== null).length
  const wallS = (end - start) / 1000
  const cpuMs = r.cpu.userMs + r.cpu.systemMs
  const out: Record<string, unknown> = { label, requests: reqs, wallS: +wallS.toFixed(1), cpuPerS: +(cpuMs / 1000 / wallS).toFixed(3), cpuMsPerReq: +(cpuMs / reqs).toFixed(1) }
  const thFile = `${stem}.threads.ndjson`
  if (existsSync(thFile)) {
    const samples = readFileSync(thFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Sample)
    // Interpolate each thread's cumulative CPU at the window bounds (a thread absent at a bound counts 0 before
    // its first sample and its last value after it ends).
    const at = (id: string, t: number) => {
      let prev: Sample | undefined, next: Sample | undefined
      for (const s of samples) { if (s.t <= t) prev = s; else { next = s; break } }
      const pv = prev?.threads[id], nv = next?.threads[id]
      if (pv === undefined && nv === undefined) return prev ? (Object.keys(prev.threads).length ? 0 : 0) : 0
      if (pv === undefined) return 0
      if (nv === undefined || !next || !prev) return pv
      return pv + ((nv - pv) * (t - prev.t)) / (next.t - prev.t)
    }
    const ids = [...new Set(samples.flatMap((s) => Object.keys(s.threads)))]
    const delta = ids.map((id) => ({ id, ms: at(id, end) - at(id, start) })).filter((x) => x.ms > 0).sort((a, b) => b.ms - a.ms)
    const main = delta[0]
    const others = delta.slice(1)
    const otherMs = others.reduce((a, x) => a + x.ms, 0)
    out.threads = { mainMsPerReq: +(main.ms / reqs).toFixed(1), otherMsPerReq: +(otherMs / reqs).toFixed(1), mainPerS: +(main.ms / 1000 / wallS).toFixed(3),
      otherPerS: +(otherMs / 1000 / wallS).toFixed(3), busyOthers: others.length, top5OtherMsPerReq: others.slice(0, 5).map((x) => +(x.ms / reqs).toFixed(2)) }
    // Steady state: the measure ends at its warmup+seconds timeout, so [end-175 s, end-5 s] lies after the
    // 30 s warmup (and after prewarm/cold first requests). Requests there: the run's in-window ready rate
    // (open loop, keeping pace) times the interval.
    const steadyMark = (r.wallClock as { steady?: number }).steady
    const a = steadyMark ?? end - 175_000, b = steadyMark ? end : end - 5_000
    const rate = (r.samples as { ready?: number | null; latency?: number | null }[]).filter((s) => s.ready != null).length
    const inWindowRate = Number(process.env.RATE ?? 5.0)
    const steadyReqs = inWindowRate * (b - a) / 1000
    const sd = ids.map((id) => ({ id, ms: at(id, b) - at(id, a) })).filter((x) => x.ms > 0).sort((p, q) => q.ms - p.ms)
    const sMain = sd[0].ms, sOther = sd.slice(1).reduce((p, x) => p + x.ms, 0)
    out.steady = { seconds: (b - a) / 1000, requests: steadyReqs, mainMsPerReq: +(sMain / steadyReqs).toFixed(1), otherMsPerReq: +(sOther / steadyReqs).toFixed(1),
      totalMsPerReq: +((sMain + sOther) / steadyReqs).toFixed(1), mainPerS: +(sMain / 1000 / ((b - a) / 1000)).toFixed(3), otherPerS: +(sOther / 1000 / ((b - a) / 1000)).toFixed(3),
      top3OtherMsPerReq: sd.slice(1, 4).map((x) => +(x.ms / steadyReqs).toFixed(2)), allRequests: rate }
  }
  const errFile = `${stem}.stderr.log`
  if (existsSync(errFile)) {
    // With an A4_STEADY_START marker, count only the steady state (after prewarm and warmup).
    const text = readFileSync(errFile, "utf8")
    const steadyGc = text.includes("A4_STEADY_START")
    let inWin = false, n = 0, eden = 0, full = 0, pause = 0, cycle = 0, kind = "", allocated = 0
    for (const line of text.split("\n")) {
      if (line.startsWith(steadyGc ? "A4_STEADY_START" : "A4_WINDOW_START")) { inWin = true; continue }
      if (line.startsWith("A4_WINDOW_END")) { inWin = false; continue }
      if (!inWin) continue
      const req = /bytes allocated this cycle: (\d+)/.exec(line)
      if (req) allocated += Number(req[1])
      const s = /START M \d+kb => (\w+)/.exec(line)
      if (s) kind = s[1]
      const e = /p=([\d.]+)ms \(max [\d.]+\), cycle ([\d.]+)ms END/.exec(line)
      if (e) { n++; pause += Number(e[1]); cycle += Number(e[2]); if (kind === "FullCollection") full++; else eden++ }
    }
    if (n) {
      // Per-request denominators: the steady interval's requests when steady-marked, else the whole window's.
      const steady = out.steady as { requests: number; seconds: number } | undefined
      const den = steadyGc && steady ? steady.requests : reqs, secs = steadyGc && steady ? steady.seconds : wallS
      out.gc = { scope: steadyGc ? "steady" : "whole window", collections: n, eden, full, pauseMsPerReq: +(pause / den).toFixed(2), cycleMsPerReq: +(cycle / den).toFixed(2),
        pausePerS: +(pause / 1000 / secs).toFixed(3), allocatedMBPerReq: +(allocated / 2 ** 20 / den).toFixed(2), allocatedMBPerS: +(allocated / 2 ** 20 / secs).toFixed(1) }
    }
  }
  out.peakRssGiB = +(r.memory.peakRss / 2 ** 30).toFixed(2)
  console.log(JSON.stringify(out))
}
