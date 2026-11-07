import { generateHeapSnapshotForDebugging, fullGC } from "bun:jsc"
import { analyzeSnapshot } from "C:/ai-work/testing/_test-runs/icm3-a4-ordpath2/analysis/heap-dom.ts"
// Positive 1: Map "preparations" holds 3 values {view: 5,000 small objects}. Positive 2: a WeakMap holds
// {deep: 3,000 objects}. Positive 3: closure variable "kept" exclusively holds an array of 4,000 objects.
// Negative: "sharedRows" is held by two closures (viewA, viewB): no exclusive attribution to either.
function makeHolder() { const preparations = new Map(); for (let i = 0; i < 3; i++) preparations.set("s" + i, { view: Array.from({ length: 5000 }, (_, k) => ({ k, t: "x" + k })) }); return () => preparations.size }
function makeWeak() { const wm = new WeakMap(); const key = {}; wm.set(key, { deep: Array.from({ length: 3000 }, (_, k) => ({ kk: k })) }); return { wm, key } }
function makeKept() { const kept = Array.from({ length: 4000 }, (_, k) => ({ q: k })); return () => kept.length }
const sharedRows = Array.from({ length: 20000 }, (_, k) => ({ k }))
function makeA() { const viewA = sharedRows; return () => viewA.length }
function makeB() { const viewB = sharedRows; return () => viewB.length }
;(globalThis as any).__h = makeHolder(); (globalThis as any).__w = makeWeak(); (globalThis as any).__k = makeKept(); (globalThis as any).__a = makeA(); (globalThis as any).__b = makeB()
fullGC()
const s = generateHeapSnapshotForDebugging() as any
const t0 = performance.now(); const r = analyzeSnapshot(s, { top: 5, names: 6, shapes: 5 }); const ms = performance.now() - t0
console.log(JSON.stringify({ ms: Math.round(ms), nodes: r.nodes, rounds: r.rounds, fromRootNodes: r.fromRootNodes, orphanRoots: r.orphanRoots, totalMB: r.totalMB, rootMB: r.rootMB, orphanShapes: r.orphanShapes, variables: r.variables, top: r.top.slice(0, 5) }, null, 1))
