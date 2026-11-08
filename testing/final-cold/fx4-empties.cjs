const fs = require("fs")
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const firsts = new Map()
for (const s of j.samples) { const prev = firsts.get(s.session); if (!prev || s.start < prev.start) firsts.set(s.session, s) }
const empties = [...firsts.values()].filter((s) => /p100_(5\d|6\d|7\d|8\d|9\d)$/.test(s.session)).sort((a, b) => a.latency - b.latency)
const seeded = [...firsts.values()].filter((s) => !/p100_(5\d|6\d|7\d|8\d|9\d)$/.test(s.session)).sort((a, b) => a.latency - b.latency)
const q = (a, p) => a[Math.min(a.length - 1, Math.floor(p * a.length))]
console.log("empties", empties.length, "lat p50", Math.round(q(empties, .5).latency), "seeded", seeded.length, "lat p50", Math.round(q(seeded, .5).latency))
for (const s of [q(empties, .25), q(empties, .5), q(empties, .9)]) {
  console.log("---", s.session, "due", Math.round(s.due), "start", Math.round(s.start), "ready", Math.round(s.ready), "latency", Math.round(s.latency))
  const tl = (s.timeline ?? []).slice().sort((a, b) => a[1] - b[1])
  for (const [name, at, ms] of tl) console.log("   ", name.padEnd(36), "at", Math.round(at), "ms", Math.round(ms))
  console.log("   own", JSON.stringify(s.own), "icm", JSON.stringify(s.icm))
}
