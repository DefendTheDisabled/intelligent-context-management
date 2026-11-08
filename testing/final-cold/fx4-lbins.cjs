const fs = require("fs")
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const ls = j.loopSeries ?? []
const bins = new Map()
for (const [at, ms] of ls) { const k = Math.floor(at / 10000) * 10; const b = bins.get(k) ?? []; b.push(ms); bins.set(k, b) }
for (const [k, b] of [...bins].sort((x, y) => x[0] - y[0]).slice(0, 12)) { b.sort((x, y) => x - y); console.log(`${k}-${k + 10}s n=${b.length} p50=${Math.round(b[Math.floor(b.length / 2)])} p90=${Math.round(b[Math.floor(b.length * 0.9)])} max=${Math.round(b.at(-1))}`) }
