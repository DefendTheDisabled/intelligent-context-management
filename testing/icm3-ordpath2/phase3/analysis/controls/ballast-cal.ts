import { fullGC, heapStats } from "bun:jsc"
import { writeSync } from "node:fs"
import { buildBallast } from "C:/ai-work/testing/_test-runs/icm3-a4-ordpath2/analysis/ballast.ts"
const scale = Number(process.env.SCALE ?? 1)
fullGC(); fullGC(); const before = heapStats()
writeSync(2, "CAL_BASE\n"); fullGC(); writeSync(2, "CAL_BASE_END\n")
const t0 = performance.now(); const b = buildBallast(scale); const buildMs = performance.now() - t0
fullGC(); fullGC(); const after = heapStats()
writeSync(2, "CAL_FULL\n"); fullGC(); writeSync(2, "CAL_FULL_END\n")
console.log(JSON.stringify({ scale, buildMs: Math.round(buildMs), heapMB: +((after.heapSize - before.heapSize) / 2 ** 20).toFixed(1), objects: after.objectCount - before.objectCount, strings: (after.objectTypeCounts.string ?? 0) - (before.objectTypeCounts.string ?? 0), extraMB: +((after.extraMemorySize - before.extraMemorySize) / 2 ** 20).toFixed(1), keep: (b.sessions as unknown[]).length }))
