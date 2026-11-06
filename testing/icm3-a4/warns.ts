// Author: Partner-Opus 2026-11-06T06:58-06:00
// Count Core's context-owner hook warnings (over budget / unavailable / failed) per hook in A4 run
// stdout logs. Usage: bun run warns.ts <stdout.log> [...]   Test-only.
import { readFileSync } from "node:fs"

for (const file of process.argv.slice(2)) {
  const text = readFileSync(file, "utf8")
  const counts = new Map<string, { n: number; elapsed: number[] }>()
  const re = /WARN \(#\d+\): context-owner hook (over budget|unavailable|failed) \{([\s\S]*?)\n\}/g
  for (const m of text.matchAll(re)) {
    const hook = /hook: "(\w+)"/.exec(m[2])?.[1] ?? "?"
    const elapsed = Number(/elapsed: ([\d.]+)/.exec(m[2])?.[1] ?? NaN)
    const key = `${m[1]}:${hook}`
    const entry = counts.get(key) ?? { n: 0, elapsed: [] }
    entry.n++
    if (Number.isFinite(elapsed)) entry.elapsed.push(elapsed)
    counts.set(key, entry)
  }
  const inactive = (text.match(/Context management is inactive/g) ?? []).length
  const parts = [...counts].sort().map(([k, v]) => `${k}=${v.n}${v.elapsed.length ? `(max ${Math.max(...v.elapsed).toFixed(0)}ms)` : ""}`)
  console.log(`${file.split(/[\\/]/).pop()}: ${parts.join(" ")}${inactive ? ` inactiveText=${inactive}` : ""}`)
}
