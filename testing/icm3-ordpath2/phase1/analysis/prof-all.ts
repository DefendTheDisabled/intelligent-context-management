// Author: Partner-Opus 2026-11-06T23:45-06:00
// ordpath2 Phase 1: print the whole-window profile (out.profile.all) with packet lines mapped to ICM source
// modules. Usage: bun run prof-all.ts <result.json> <packet server.js> <requestsInWindow> [section=all] [top=40]
// Sections: outer, entry, incl, inner, native, coreIncl, coreLeaf, allLeaf, all. Test-only.
import { readFileSync } from "node:fs"

const [resultFile, serverFile, reqArg, section = "all", topArg] = process.argv.slice(2)
const top = Number(topArg ?? 40)
const requests = Number(reqArg)
const result = JSON.parse(readFileSync(resultFile, "utf8"))
const lines = readFileSync(serverFile, "utf8").split("\n")
const starts: { line: number; module: string }[] = []
lines.forEach((text, index) => {
  const m = /^\/\/ (\S*\.(?:ts|js|mjs))\s*$/.exec(text)
  if (m) starts.push({ line: index + 1, module: m[1].replace(/^.*?\/worktree\//, "").replace(/^(\.\.\/)+/, "") })
})
const moduleOf = (line: number) => {
  let lo = 0, hi = starts.length - 1, found = "?"
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (starts[mid].line <= line) { found = starts[mid].module; lo = mid + 1 } else hi = mid - 1 }
  return found
}
const label = (frame: string) => frame.split(" > ").map((f) => {
  const m = /^(.*)@server\.js:(\d+)$/.exec(f)
  if (!m) return f
  const line = Number(m[2])
  return `${m[1]}:${line} [${moduleOf(line)}] ${(lines[line - 1] ?? "").trim().slice(0, 70)}`
}).join("\n            > ")
const a = result.profile?.all
if (!a) throw new Error("no profile.all")
const perReq = (ms: number) => (ms / requests).toFixed(2)
console.log(`window ${(a.toTs - a.fromTs).toFixed(1)} s; traces ${a.traces} (empty ${a.emptyTraces}); sampled ${a.sampledMs} ms; ICM ${a.icmMs} ms = ${perReq(a.icmMs)} ms/req over ${requests} requests; non-ICM ${(a.sampledMs - a.icmMs).toFixed(0)} ms = ${perReq(a.sampledMs - a.icmMs)} ms/req`)
const show = (title: string, list: [string, number][] | undefined, n = top) => {
  if (!list) return
  console.log(`\n## ${title}`)
  for (const [frame, ms] of list.slice(0, n)) console.log(`  ${String(Math.round(ms)).padStart(6)} ms ${perReq(ms).padStart(6)}/req ${(100 * ms / a.icmMs).toFixed(1).padStart(5)}%icm  ${label(frame)}`)
}
const want = (s: string) => section === "all" || section.split(",").includes(s)
if (want("outer")) show("ICM outermost frame (entry point)", a.icmOutermost)
if (want("entry")) show("ICM outermost three frames", a.icmEntry3)
if (want("incl")) show("ICM inclusive", a.icmInclusive)
if (want("inner")) show("ICM innermost frame", a.icmInnermost)
if (want("native")) show("native leaf under ICM", a.icmNativeLeaf)
if (want("coreIncl")) show("non-ICM inclusive", a.coreInclusive)
if (want("coreLeaf")) show("non-ICM leaf", a.coreLeaf)
if (want("allLeaf")) show("leaf, all samples", a.allLeaf)
