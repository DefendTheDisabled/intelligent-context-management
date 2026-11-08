const fs = require("fs")
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const ol = (j.ownLog ?? []).filter((e) => e.ms > 3000)
const byEnd = new Map()
for (const e of ol) { const k = Math.round((e.at + e.ms) / 200) * 200; const a = byEnd.get(k) ?? []; a.push(e); byEnd.set(k, a) }
for (const [k, a] of [...byEnd].sort((x, y) => x[0] - y[0])) {
  if (a.length < 3) continue
  const hooks = {}; for (const e of a) hooks[e.hook] = (hooks[e.hook] ?? 0) + 1
  const starts = a.map((e) => Math.round(e.at)); 
  console.log("end~", k, "n", a.length, JSON.stringify(hooks), "starts", Math.min(...starts), "-", Math.max(...starts), "seeded", a.filter((e) => /p50_/.test(e.session)).length)
}
