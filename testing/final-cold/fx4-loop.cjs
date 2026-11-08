const fs = require("fs")
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
// loop lateness series [at, ms]
const ls = j.loopSeries ?? []
const big = ls.filter(([at, ms]) => ms > 300).map(([at, ms]) => `${Math.round(at)}:${Math.round(ms)}`)
console.log("loop >300ms (at:ms):", big.slice(0, 60).join(" "))
console.log("eventLoop", JSON.stringify(j.eventLoop).slice(0, 400))
// ownLog around 79.2 s
const ol = j.ownLog ?? []
const ending = ol.filter((e) => e.at + e.ms > 78800 && e.at + e.ms < 79500)
const byHook = {}
for (const e of ending) byHook[e.hook] = (byHook[e.hook] ?? 0) + 1
console.log("own hooks ending 78.8-79.5 s:", JSON.stringify(byHook))
const long = ol.filter((e) => e.ms > 20000).map((e) => `${e.session.slice(-6)}:${e.hook}:${Math.round(e.at)}+${Math.round(e.ms)}`)
console.log("own >20s:", long.length, long.slice(0, 12).join(" "))
console.log("windows", JSON.stringify(j.windows).slice(0, 600))
