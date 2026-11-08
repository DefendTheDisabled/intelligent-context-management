const fs = require("fs")
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const isEmpty = (id) => /p100_(5\d|6\d|7\d|8\d|9\d)$/.test(id)
const out = []
for (const s of j.samples) {
  if (!isEmpty(s.session)) continue
  const pr = (s.timeline ?? []).find((t) => t[0] === "own.preRender")
  if (!pr) continue
  out.push([s.session.slice(-2), s.turn, s.step, Math.round(s.start + pr[1]), Math.round(pr[2]), Math.round(s.start + pr[1] + pr[2])])
}
out.sort((a, b) => a[3] - b[3])
for (const r of out.filter((r) => r[4] > 2000)) console.log(r.join("\t"))
console.log("count empties' preRenders", out.length, "over 2s", out.filter((r) => r[4] > 2000).length)
