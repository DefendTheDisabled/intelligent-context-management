// Author: Partner-Opus 2026-11-08T14:20-06:00
// Final cold scope: loop passes and time per own hook, by session class, from result JSONs (ownLog `passes`).
// Usage: node own-passes.cjs [--empty <regex>] label=result.json ...
const fs = require("fs")
const args = process.argv.slice(2)
let empty = /p100_(5\d|6\d|7\d|8\d|9\d)$/
const i = args.indexOf("--empty"); if (i >= 0) { empty = new RegExp(args[i + 1]); args.splice(i, 2) }
const q = (a, p) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN }
for (const arg of args) {
  const [label, file] = arg.split("=")
  const j = JSON.parse(fs.readFileSync(file, "utf8"))
  const log = (j.ownLog ?? []).filter((e) => typeof e.passes === "number" && !e.phantom)
  console.log(`### ${label} (${log.length} own hook calls with passes)`)
  for (const cls of ["empty", "other"]) {
    const by = new Map()
    for (const e of log) { if ((cls === "empty") !== empty.test(e.session)) continue; const a = by.get(e.hook) ?? []; a.push(e); by.set(e.hook, a) }
    for (const [hook, a] of [...by].sort()) {
      const passes = a.map((e) => e.passes), ms = a.map((e) => e.ms), per = a.filter((e) => e.passes > 0).map((e) => e.ms / e.passes)
      console.log(`  ${cls.padEnd(5)} ${hook.padEnd(24)} n=${String(a.length).padStart(5)} passes p50/p95=${q(passes, .5)}/${q(passes, .95)} ms p50/p95=${Math.round(q(ms, .5))}/${Math.round(q(ms, .95))} ms/pass p50=${Math.round(q(per, .5))}`)
    }
  }
}
