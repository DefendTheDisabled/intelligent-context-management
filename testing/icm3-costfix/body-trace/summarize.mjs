// Author: Partner-Opus 2026-11-06 — aggregate body-trace NDJSON: which body fields of
// non-presented rows (omitted / outside / replaced / untagged) each lib/ site reads.
// Usage: node summarize.mjs <trace.ndjson> [--depth N] [--all]
import { readFileSync } from "node:fs"
const [file, ...rest] = process.argv.slice(2)
const depth = Number(rest[rest.indexOf("--depth") + 1]) || 2
const all = rest.includes("--all")
const reads = new Map(), copies = new Map()
for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue
    const e = JSON.parse(line)
    const site = e.site.split(" < ").slice(0, e.kind === "copy" ? 3 : depth).join(" < ")
    const key = e.kind === "copy" ? site : `${e.field} | ${site}`
    const target = e.kind === "copy" ? copies : reads
    let agg = target.get(key)
    if (!agg) target.set(key, (agg = { counts: {}, files: new Set() }))
    for (const [state, n] of Object.entries(e.counts)) agg.counts[state] = (agg.counts[state] ?? 0) + n
    agg.files.add(e.file?.split(/[\\/]/).pop())
}
const hidden = (state) => !/:presented$/.test(state)
console.log("## Reads of body fields on rows/fields not presented raw")
for (const [key, agg] of [...reads].sort()) {
    const states = Object.entries(agg.counts).filter(([s]) => all || hidden(s))
    if (!states.length) continue
    console.log(`${key} | ${states.map(([s, n]) => `${s}=${n}`).join(" ")} | presented=${Object.entries(agg.counts).filter(([s]) => !hidden(s)).reduce((a, [, n]) => a + n, 0)} | files=${agg.files.size}`)
}
console.log("\n## structuredClone of traced rows (rows copied, by state)")
for (const [site, agg] of [...copies].sort())
    console.log(`${site} | ${Object.entries(agg.counts).map(([s, n]) => `${s}=${n}`).join(" ")} | files=${agg.files.size}`)
