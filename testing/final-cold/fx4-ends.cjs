const fs = require("fs")
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const firsts = new Map()
for (const s of j.samples) { const prev = firsts.get(s.session); if (!prev || s.start < prev.start) firsts.set(s.session, s) }
const isEmpty = (id) => /p100_(5\d|6\d|7\d|8\d|9\d)$/.test(id)
const rows = []
for (const s of firsts.values()) {
  const pr = (s.timeline ?? []).find((t) => t[0] === "own.preRender")
  if (!pr) continue
  rows.push({ id: s.session, empty: isEmpty(s.session), startAbs: s.start + pr[1], endAbs: s.start + pr[1] + pr[2], ms: pr[2] })
}
const q = (a, p) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))]
for (const kind of [true, false]) {
  const r = rows.filter((x) => x.empty === kind)
  console.log(kind ? "EMPTY" : "SEEDED", "n", r.length, "preRender start abs p10/50/90", [.1,.5,.9].map((p) => Math.round(q(r.map((x) => x.startAbs), p))).join("/"),
    "end abs p10/50/90", [.1,.5,.9].map((p) => Math.round(q(r.map((x) => x.endAbs), p))).join("/"), "dur p10/50/90", [.1,.5,.9].map((p) => Math.round(q(r.map((x) => x.ms), p))).join("/"))
}
const seededEnds = rows.filter((x) => !x.empty).map((x) => Math.round(x.endAbs)).sort((a, b) => a - b)
console.log("seeded preRender ends (abs ms):", seededEnds.join(" "))
const emptyEnds = rows.filter((x) => x.empty).map((x) => Math.round(x.endAbs)).sort((a, b) => a - b)
console.log("empty preRender ends (abs ms):", emptyEnds.join(" "))
