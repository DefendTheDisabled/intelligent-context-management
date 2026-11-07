import { generateHeapSnapshotForDebugging, fullGC } from "bun:jsc"
function makeHolder() { const preparations = new Map(); for (let i = 0; i < 2; i++) preparations.set("s" + i, { view: Array.from({ length: 5000 * (i + 1) }, (_, k) => ({ k, t: "x" + k })), frame: { big: Array.from({ length: 2000 }, (_, k) => ({ k })) } }); return () => preparations.size }
;(globalThis as any).__h = makeHolder()
fullGC()
const s = generateHeapSnapshotForDebugging() as any
const F = 7, n = s.nodes.length / F, idToIdx = new Map(); for (let i = 0; i < n; i++) idToIdx.set(s.nodes[i * F], i)
const view = s.edgeNames.indexOf("view")
const viewTargets: number[] = []
for (let e = 0; e < s.edges.length; e += 4) if (s.edgeTypes[s.edges[e + 2]] === "Property" && s.edges[e + 3] === view) { viewTargets.push(s.edges[e + 1]); console.log("view edge", s.edges[e], "->", s.edges[e + 1], "class", s.nodeClassNames[s.nodes[idToIdx.get(s.edges[e + 1]) * F + 2]], "size", s.nodes[idToIdx.get(s.edges[e + 1]) * F + 1]) }
for (const t of viewTargets) { const preds: string[] = []; let outN = 0; for (let e = 0; e < s.edges.length; e += 4) { if (s.edges[e + 1] === t) preds.push(s.edges[e] + ":" + s.edgeTypes[s.edges[e + 2]] + ":" + s.nodeClassNames[s.nodes[idToIdx.get(s.edges[e]) * F + 2]]); if (s.edges[e] === t) outN++ } console.log("target", t, "preds", preds.join(" "), "outEdges", outN) }
