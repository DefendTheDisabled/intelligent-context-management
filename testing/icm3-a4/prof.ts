// Author: Partner-Opus 2026-11-06T06:10-06:00
// A4 CPU-profile attribution: Bun --cpu-prof output (Chrome .cpuprofile) aligned to the harness clock by
// the a4ProfileMarker spins, then split into request windows by state. Reports sampled ms, ICM-frame ms
// (frames from the ICM packet), Core-only ms, and top ICM functions (inclusive and self).
// Usage: bun run prof.ts <profile.cpuprofile> <result.json> [top=25]   Test-only.
import { readFileSync } from "node:fs"

const [profFile, resultFile, topArg] = process.argv.slice(2)
const top = Number(topArg ?? 25)
const prof = JSON.parse(readFileSync(profFile, "utf8"))
const result = JSON.parse(readFileSync(resultFile, "utf8"))
type Node = { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[] }
const nodes = new Map<number, Node>((prof.nodes as Node[]).map((n) => [n.id, n]))
const parent = new Map<number, number>()
for (const n of nodes.values()) for (const c of n.children ?? []) parent.set(c, n.id)
const isIcm = (n: Node) => /[\\/]a4[\\/]packet[\\/]/.test(n.callFrame.url) || /packet[\\/]server\.js/.test(n.callFrame.url)
const name = (n: Node) => `${n.callFrame.functionName || "(anon)"}@${(n.callFrame.url.split(/[\\/]/).pop() ?? "")}:${n.callFrame.lineNumber}`
const stackCache = new Map<number, number[]>()
const stack = (id: number): number[] => {
  const hit = stackCache.get(id)
  if (hit) return hit
  const out: number[] = []
  for (let x: number | undefined = id; x !== undefined; x = parent.get(x)) out.push(x)
  stackCache.set(id, out)
  return out
}
// sample times in µs
const times: number[] = []
let t = prof.startTime
for (const d of prof.timeDeltas as number[]) { t += d; times.push(t) }
const samples = prof.samples as number[]
const interval = (prof.endTime - prof.startTime) / Math.max(1, samples.length) / 1000 // ms per sample (mean)
// Clock alignment from the marker spins
const markerTimes = samples.map((id, i) => (stack(id).some((x) => nodes.get(x)!.callFrame.functionName === "a4ProfileMarker") ? times[i] : NaN)).filter(Number.isFinite)
const marks = result.profileMarks as { start: number; end: number }[]
if (!markerTimes.length || !marks?.length) throw new Error("no marker samples or marks")
const firstCluster = markerTimes[0]
const offset = firstCluster - marks[0].start * 1000
const lastCluster = markerTimes.at(-1)!
const check = marks.length > 1 ? (lastCluster - offset) / 1000 - marks[1].start : NaN
console.log(`profile samples=${samples.length} mean interval=${interval.toFixed(3)} ms; marker samples=${markerTimes.length}; end-marker alignment error≈${check.toFixed(1)} ms`)
const toProf = (ms: number) => ms * 1000 + offset
// Windows by state
const bySession = new Map<string, any[]>()
for (const s of result.samples) { const l = bySession.get(s.session) ?? []; l.push(s); bySession.set(s.session, l) }
const windows: Record<string, [number, number][]> = { cold: [], ordinary: [], floor: [], live: [], manage: [] }
for (const list of bySession.values()) list.forEach((s, i) => {
  if (s.ready === undefined || s.ready === null) return
  const kind = String(s.kind)
  const state = i === 0 ? "cold" : s.icm?.["owner.floor"] ? "floor" : kind.endsWith(":withhold") ? "live" : kind.endsWith(":manage") ? "manage" : "ordinary"
  // A manage window also covers the tool execution until the next request starts.
  const end = state === "manage" && list[i + 1] ? list[i + 1].start : s.ready
  windows[state].push([toProf(s.start), toProf(end)])
})
const inWindows = (w: [number, number][], x: number) => w.some(([a, b]) => x >= a && x <= b)
for (const [state, w] of Object.entries(windows)) {
  if (!w.length) continue
  let total = 0, icm = 0
  const incl = new Map<string, number>(), self = new Map<string, number>(), icmSelf = new Map<string, number>()
  samples.forEach((id, i) => {
    if (!inWindows(w, times[i])) return
    const dt = (times[i] - (times[i - 1] ?? times[i])) / 1000 || interval
    const st = stack(id)
    const leaf = nodes.get(st[0])!
    if (leaf.callFrame.functionName === "(idle)" || leaf.callFrame.functionName === "(program)") return
    total += dt
    self.set(name(leaf), (self.get(name(leaf)) ?? 0) + dt)
    const icmFrames = st.map((x) => nodes.get(x)!).filter(isIcm)
    if (icmFrames.length) {
      icm += dt
      const seen = new Set<string>()
      for (const f of icmFrames) { const k = name(f); if (!seen.has(k)) { seen.add(k); incl.set(k, (incl.get(k) ?? 0) + dt) } }
      const k = name(icmFrames[0])
      icmSelf.set(k, (icmSelf.get(k) ?? 0) + dt)
    }
  })
  const windowMs = w.reduce((a, [x, y]) => a + (y - x) / 1000, 0)
  console.log(`\n## ${state}: windows=${w.length} wall=${windowMs.toFixed(0)} ms; sampled CPU=${total.toFixed(0)} ms; with ICM frames=${icm.toFixed(0)} ms (${(100 * icm / Math.max(1, total)).toFixed(0)}%)`)
  const fmt = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, v]) => `  ${v.toFixed(1).padStart(8)} ms  ${k}`).join("\n")
  console.log(`ICM inclusive (top ${top}):\n${fmt(incl)}`)
  console.log(`ICM innermost frame (top ${top}):\n${fmt(icmSelf)}`)
  console.log(`self, all code (top 12):\n${[...self].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `  ${v.toFixed(1).padStart(8)} ms  ${k}`).join("\n")}`)
}
