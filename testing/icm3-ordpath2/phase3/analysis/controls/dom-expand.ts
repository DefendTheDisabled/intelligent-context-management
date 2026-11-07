import { generateHeapSnapshotForDebugging, fullGC } from "bun:jsc"
import { analyzeSnapshot } from "C:/ai-work/testing/_test-runs/icm3-a4-ordpath2/analysis/heap-dom.ts"
function makeHolder() { const preparations = new Map(); for (let i = 0; i < 2; i++) preparations.set("s" + i, { view: Array.from({ length: 5000 * (i + 1) }, (_, k) => ({ k, t: "x" + k })), frame: { big: Array.from({ length: 2000 }, (_, k) => ({ k })) } }); return () => preparations.size }
function makeState() { const state = { messageRefs: { byRef: new Map(Array.from({ length: 3000 }, (_, k) => ["msg" + k, "raw" + k])) }, small: [1] }; return () => state }
;(globalThis as any).__h = makeHolder(); (globalThis as any).__s = makeState()
fullGC()
const r = analyzeSnapshot(generateHeapSnapshotForDebugging() as any, { expand: ["state", "messageRefs"], expandShapes: [["view", "frame"]] } as any)
console.log(JSON.stringify(r.expanded, null, 1))
