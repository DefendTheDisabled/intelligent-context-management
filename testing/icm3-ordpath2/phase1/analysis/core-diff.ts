// Author: Partner-Opus 2026-11-07T01:05-06:00 — ordpath2: Core-only frames, ICM arm minus empty-owner arm, ms/request.
import { readFileSync } from "node:fs"
const [icmFile, noopFile, icmReq, noopReq, kind = "coreLeaf", topArg = "25"] = process.argv.slice(2)
const load = (f: string) => JSON.parse(readFileSync(f, "utf8")).profile.all
const a = load(icmFile), b = load(noopFile), ra = Number(icmReq), rb = Number(noopReq)
const map = (list: [string, number][], r: number) => new Map(list.map(([k, v]) => [k, v / r]))
const ma = map(a[kind], ra), mb = map(b[kind], rb)
const keys = new Set([...ma.keys(), ...mb.keys()])
const rows = [...keys].map((k) => [k, (ma.get(k) ?? 0) - (mb.get(k) ?? 0), ma.get(k) ?? 0, mb.get(k) ?? 0] as const).sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]))
console.log(`${kind}: ICM arm non-ICM ${((a.sampledMs - a.icmMs) / ra).toFixed(1)} ms/req, empty owner ${(b.sampledMs / rb).toFixed(1)} ms/req`)
for (const [k, d, x, y] of rows.slice(0, Number(topArg))) console.log(`  ${d >= 0 ? "+" : ""}${d.toFixed(2).padStart(6)}  (icm ${x.toFixed(2)}, noop ${y.toFixed(2)})  ${k}`)