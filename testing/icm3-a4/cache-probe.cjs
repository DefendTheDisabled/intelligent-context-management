// Author: Partner-Opus 2026-11-08T03:50-06:00
// Stall A/B file-cache probe: N reads of 4 KiB at pseudo-random 4 KiB-aligned offsets (fixed seed) of a database
// copy, timed one by one. A page not in the system file cache costs a device read (tens of microseconds on this
// NVMe); a cached page costs a memory copy (a few). The probe warms only N pages (8 MiB at N = 2000).
// Usage: node cache-probe.cjs <file> [N] [seed]  -> one JSON line
const fs = require("fs")
const [file, nArg, seedArg] = process.argv.slice(2)
const n = Number(nArg ?? 2000)
let seed = Number(seedArg ?? 1729) >>> 0
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
const fd = fs.openSync(file, "r")
const size = fs.fstatSync(fd).size, pages = Math.floor(size / 4096)
const buf = Buffer.alloc(4096), us = []
const t0 = process.hrtime.bigint()
for (let i = 0; i < n; i++) {
  const page = Math.floor(rand() * pages)
  const a = process.hrtime.bigint()
  fs.readSync(fd, buf, 0, 4096, page * 4096)
  us.push(Number(process.hrtime.bigint() - a) / 1000)
}
const total = Number(process.hrtime.bigint() - t0) / 1e6
fs.closeSync(fd)
us.sort((a, b) => a - b)
const q = (p) => +us[Math.min(us.length - 1, Math.floor(p * us.length))].toFixed(1)
console.log(JSON.stringify({ file, bytes: size, reads: n, totalMs: +total.toFixed(1), meanUs: +(total * 1000 / n).toFixed(1), p10: q(0.1), p50: q(0.5), p90: q(0.9), p99: q(0.99), over20us: us.filter((x) => x > 20).length }))
