// Author: Partner-Opus 2026-11-06T10:35-06:00
// Print an A4 in-process JSC profile (out.profile[state]) with bundle lines mapped to ICM source modules.
// Usage: bun run prof-show.ts <result.json> <packet server.js> [states=all] [top=25]   Test-only.
import { readFileSync } from "node:fs"

const [resultFile, serverFile, statesArg, topArg] = process.argv.slice(2)
const top = Number(topArg ?? 25)
const result = JSON.parse(readFileSync(resultFile, "utf8"))
const lines = readFileSync(serverFile, "utf8").split("\n")
// Module boundaries: Bun emits "// ../../lib/x.ts" (relative path) before each module.
const starts: { line: number; module: string }[] = []
lines.forEach((text, index) => {
  const match = /^\/\/ (\S*(?:lib|index)\S*\.(?:ts|js|mjs))\s*$/.exec(text)
  if (match) starts.push({ line: index + 1, module: match[1].replace(/^(\.\.\/)+/, "") })
})
const moduleOf = (line: number) => {
  let lo = 0, hi = starts.length - 1, found = "?"
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (starts[mid].line <= line) { found = `${starts[mid].module}+${line - starts[mid].line}`; lo = mid + 1 } else hi = mid - 1
  }
  return found
}
const label = (frame: string) => {
  const match = /^(.*)@server\.js:(\d+)/.exec(frame)
  if (!match) return frame
  const line = Number(match[2])
  return `${match[1]}:${line} [${moduleOf(line).replace(/\+\d+$/, "")}] ${(lines[line - 1] ?? "").trim().slice(0, 90)}`
}
const profile = result.profile ?? {}
const states = statesArg && statesArg !== "all" ? statesArg.split(",") : Object.keys(profile)
for (const state of states) {
  const p = profile[state]
  if (!p) continue
  console.log(`\n## ${state}: windows=${p.windows} wall=${Math.round(p.wallMs)} sampled=${Math.round(p.sampledMs)} icm=${Math.round(p.icmMs)}`)
  console.log("inclusive:")
  for (const [frame, ms] of (p.icmInclusive ?? []).slice(0, top)) console.log(`  ${String(Math.round(ms)).padStart(7)}  ${(100 * ms / p.sampledMs).toFixed(1).padStart(5)}%  ${label(frame)}`)
  console.log("innermost:")
  for (const [frame, ms] of (p.icmInnermost ?? []).slice(0, top)) console.log(`  ${String(Math.round(ms)).padStart(7)}  ${(100 * ms / p.sampledMs).toFixed(1).padStart(5)}%  ${label(frame)}`)
  if (p.nonIcmNearLeaf) {
    console.log("non-ICM near leaf:")
    for (const [frame, ms] of p.nonIcmNearLeaf.slice(0, 10)) console.log(`  ${String(Math.round(ms)).padStart(7)}  ${(100 * ms / p.sampledMs).toFixed(1).padStart(5)}%  ${frame}`)
  }
}
