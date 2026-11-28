// Author: Partner-Opus 2026-11-07. D3 P2 outcome census from ICM debug logs (recheck 4 SH2): for each XDG root given,
// count floors, recovery reads retained / not retained (by reason) / released (by reason), and the floor's own-commit
// recovery qualification (qualified, or not qualified by reason). Usage: bun p2-reasons.ts <label>=<xdg root> ...
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
const walk = (dir: string): string[] => { try { return readdirSync(dir).flatMap((name) => { const p = path.join(dir, name)
  return statSync(p).isDirectory() ? walk(p) : p.endsWith(".log") ? [p] : [] }) } catch { return [] } }
const reasonOf = (line: string) => /reason=([^|]+?)(\s+\w+=|$)/.exec(line)?.[1]?.trim() ?? "?"
const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1)
for (const arg of process.argv.slice(2)) {
  const [label, root] = arg.includes("=") ? arg.split(/=(.*)/s) : [path.basename(arg), arg]
  // CP-ctx-100: the new root under the data folder; runs before it kept logs under config.
  const c = new Map<string, number>(), notRetained = new Map<string, number>(), released = new Map<string, number>(), declined = new Map<string, number>()
  for (const file of files) for (const line of readFileSync(file, "utf8").split("\n")) {
    if (/ICM floor planned/.test(line)) bump(c, "floor planned")
    if (/Overflow phase entered/.test(line)) bump(c, "overflow phase entered")
    if (/ICM recovery candidate retained/.test(line)) bump(c, "retained")
    if (/recovery candidate not retained; the process retention ceiling/.test(line)) bump(notRetained, "ceiling")
    if (/recovery candidate not retained; its read is over the per-read cap/.test(line)) bump(notRetained, "per-read cap")
    if (/ICM recovery candidate not retained \|/.test(line)) bump(notRetained, reasonOf(line))
    if (/ICM recovery candidate released/.test(line)) bump(released, reasonOf(line))
    if (/withholding recovery qualified from the floor's own commit/.test(line)) bump(c, "qualified")
    if (/withholding recovery not qualified from the floor's own commit/.test(line)) bump(declined, reasonOf(line))
  }
  const fmt = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ") || "none"
  console.log(`${label} (${files.length} logs): ${fmt(c)}`)
  console.log(`  floor own-commit recovery not qualified: ${fmt(declined)}`)
  console.log(`  read not retained: ${fmt(notRetained)}`)
  console.log(`  read released: ${fmt(released)}`)
}