// Author: Partner-Opus 2026-11-07T08:40-06:00 - D3 timer calibration readout (recheck ff3edd5f section 5).
// For each A4 result: the own-promise log per hook (n, p50/p95/max ms, rejected, overlapping, settled after the
// request was ready, settled after the measured program ended, phantom plant entries), the drain at teardown,
// and the Core-waited owner timer beside the own timer, so a plant's expected shift can be checked.
// Usage: bun testing/icm3-a4/own-calib.ts label=result.json [label=result.json ...]
import { readFileSync } from "node:fs"

type Own = { hook: string; ms: number; rejected?: true; overlap?: number; afterReady?: true; afterEnd?: true; phantom?: true }
const q = (xs: number[], p: number) => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))] }
const f = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : "-")
for (const arg of process.argv.slice(2)) {
    const [label, file] = arg.split("=")
    const r = JSON.parse(readFileSync(file, "utf8")) as { ownPlant?: string | null; ownLog?: Own[]; ownDrain?: unknown; ownAtEnd?: unknown[]
        hooks?: Record<string, { p50: number; p95: number; n: number }>; samples?: { own?: Record<string, number>; icm?: Record<string, number> }[] }
    console.log(`\n### ${label}  plant=${r.ownPlant ?? "none"}`)
    console.log(`drain: ${JSON.stringify(r.ownDrain)}  outstanding at program end: ${r.ownAtEnd?.length ?? "?"}`)
    const log = r.ownLog ?? []
    for (const hook of [...new Set(log.map((x) => x.hook))].sort()) {
        const all = log.filter((x) => x.hook === hook), real = all.filter((x) => !x.phantom), ms = real.map((x) => x.ms)
        console.log(`${hook}: n=${real.length} own p50/p95/max=${f(q(ms, 0.5))}/${f(q(ms, 0.95))}/${f(Math.max(...ms))}` +
            ` rejected=${real.filter((x) => x.rejected).length} overlapping=${all.filter((x) => x.overlap).length}` +
            ` afterReady=${real.filter((x) => x.afterReady).length} afterEnd=${real.filter((x) => x.afterEnd).length}` +
            ` phantom=${all.filter((x) => x.phantom).length}` +
            (r.hooks?.[`owner.${hook}`] ? `  core-waited owner p50/p95=${f(r.hooks[`owner.${hook}`].p50)}/${f(r.hooks[`owner.${hook}`].p95)}` : ""))
    }
}
