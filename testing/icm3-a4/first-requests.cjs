// Author: Partner-Opus 2026-11-08T08:40-06:00
// Burst first requests by population: each session's first request (turn 0, step 0), split into seeded sessions
// (with stored history) and empty ones (no history in the database: fix4's population creates 50). Prints due->ready
// and due->start quantiles, the ICM context-hook own time, the slowest non-host statements those requests made
// (`dbq`: [where, sql head, ms, rows]) and, per population, completion times.
// Usage: node first-requests.cjs [--empty <id prefix>] <label>=<result.json> ...  (sessions whose ID starts with the prefix are the
// empty population; without it every session counts as seeded). A first request with no ready time is "unfinished".
const fs = require("fs")
const q = (xs, p) => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))] }
const f = (x) => Number.isFinite(x) ? (x >= 10000 ? (x / 1000).toFixed(1) + "s" : x.toFixed(0)) : "-"
const argv = process.argv.slice(2)
let emptyPrefix
if (argv[0] === "--empty") { emptyPrefix = argv[1]; argv.splice(0, 2) }
for (const arg of argv) {
  const [label, file] = arg.split("=")
  const j = JSON.parse(fs.readFileSync(file, "utf8"))
  const plan = JSON.parse(fs.readFileSync(j.plan, "utf8"))
  const seededIds = new Set((plan.sessions || []).filter((s) => s.size > 0).map((s) => s.id))
  const firsts = new Map()
  for (const s of j.samples) if (s.turn === 0 && s.step === 0 && !firsts.has(s.session)) firsts.set(s.session, s)
  const groups = { seeded: [], empty: [] }
  for (const [id, s] of firsts) {
    const empty = emptyPrefix !== undefined && id.startsWith(emptyPrefix)
    groups[empty ? "empty" : "seeded"].push(s)
  }
  console.log(`### ${label}  sessions=${firsts.size} (seeded ${groups.seeded.length}, empty ${groups.empty.length})`)
  for (const [name, list] of Object.entries(groups)) {
    if (!list.length) continue
    const finished = list.filter((s) => Number.isFinite(s.ready)), unfinished = list.length - finished.length
    const lat = finished.map((s) => s.ready - s.due), wait = list.map((s) => s.start - s.due)
    const ctx = list.map((s) => s.own?.["session.context"] ?? s.icm?.["plugin.icm.context"] ?? NaN).filter(Number.isFinite)
    const done = finished.map((s) => s.ready / 1000)
    console.log(`  ${name}: due->ready p50/p95/max ${f(q(lat, .5))}/${f(q(lat, .95))}/${f(Math.max(...lat))}; due->start p50/p95 ${f(q(wait, .5))}/${f(q(wait, .95))}; ctx own p50/p95 ${f(q(ctx, .5))}/${f(q(ctx, .95))}; ready at p50/max ${q(done, .5).toFixed(0)}s/${Math.max(...done).toFixed(0)}s; unfinished ${unfinished}`)
    const stm = []
    for (const s of list) for (const d of s.dbq || []) stm.push({ session: s.session, where: d[0], sql: String(d[1]).slice(0, 60), ms: d[2], rows: d[3] })
    stm.sort((a, b) => b.ms - a.ms)
    if (stm.length) {
      const over = stm.filter((x) => x.ms >= 1000).length
      console.log(`    non-host statements: ${stm.length}, >=1 s: ${over}, slowest ${stm.slice(0, 3).map((x) => `${x.where} ${x.ms.toFixed(0)}ms rows=${x.rows} [${x.sql}]`).join(" | ")}`)
    }
  }
}
