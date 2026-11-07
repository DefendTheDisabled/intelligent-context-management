import { generateHeapSnapshotForDebugging, fullGC } from "bun:jsc"
import { analyzeSnapshot } from "C:/ai-work/testing/_test-runs/icm3-a4-ordpath2/analysis/heap-dom.ts"
function makeWeak() { const wm = new WeakMap(); const key = { iAmKey: 1 }; wm.set(key, { deep: Array.from({ length: 3000 }, (_, k) => ({ kk: k })) }); return { wm, key } }
;(globalThis as any).__w = makeWeak()
fullGC()
const s = generateHeapSnapshotForDebugging() as any
const deep = s.edgeNames.indexOf("deep"), kk = s.edgeNames.indexOf("kk"), iAmKey = s.edgeNames.indexOf("iAmKey")
let deepEdges = 0, kkEdges = 0, keyEdges = 0
for (let e = 0; e < s.edges.length; e += 4) { const t = s.edgeTypes[s.edges[e + 2]]; if (t !== "Property") continue; if (s.edges[e + 3] === deep) deepEdges++; if (s.edges[e + 3] === kk) kkEdges++; if (s.edges[e + 3] === iAmKey) keyEdges++ }
console.log("edgeName idx deep/kk/iAmKey", deep, kk, iAmKey, "edges", deepEdges, kkEdges, keyEdges)
const r = analyzeSnapshot(s, { top: 3, names: 3, shapes: 8 })
console.log(JSON.stringify(r.orphanShapes))
console.log(JSON.stringify(r.top))
