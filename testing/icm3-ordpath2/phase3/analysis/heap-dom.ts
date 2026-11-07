// ordpath2 Phase 3 (test-only): in-process retained-heap attribution for a JSC GCDebugging heap snapshot
// (bun:jsc generateHeapSnapshotForDebugging). Builds the dominator tree (Cooper-Harvey-Kennedy) and
// accumulates retained sizes.
//
// Instrument limit, calibrated: JSC's snapshot builder records no edges from a Map/Set/WeakMap to its
// entries (the Map points only at a butterfly cell). Live values held only through such storage are
// therefore unreachable from <root> in the snapshot graph ("orphans"). This analyzer attaches <root> and
// every orphan component to a virtual super-root, so orphans are attributed by their own shape: class plus
// the root object's own property names. ICM keeps per-session state in Maps/WeakMaps, so its state shows
// up chiefly as orphan shapes.
//
// Reports:
//   - orphanShapes: retained bytes summed per orphan-root shape (one row per shape, with root count);
//   - variables / properties: per closure-variable / property edge name, the summed retained bytes of its
//     distinct targets (allMB) and of the targets that edge's holder dominates (exclusiveMB);
//   - top: the largest dominators with their shortest path from the super-root.
// Node fields (7): id, size, classNameIndex, flags, labelIndex, cellAddress, wrappedAddress.
// Edge fields (4): fromId, toId, edgeTypeIndex, data (edge-name index for Property/Variable, else index).
type Snapshot = { nodes: (number | string)[]; nodeClassNames: string[]; edges: number[]; edgeTypes: string[]; edgeNames: string[]; labels: string[] }

export function analyzeSnapshot(s: Snapshot, opts: { top?: number; names?: number; shapes?: number; pathDepth?: number } = {}) {
  const F = 7, top = opts.top ?? 60, nameTop = opts.names ?? 60, shapeTop = opts.shapes ?? 60, depthMax = opts.pathDepth ?? 24
  const n0 = s.nodes.length / F, n = n0 + 1, SUPER = n0
  const idToIdx = new Map<number, number>()
  for (let i = 0; i < n0; i++) idToIdx.set(s.nodes[i * F] as number, i)
  const size = new Float64Array(n), cls = new Int32Array(n).fill(-1), lbl = new Int32Array(n).fill(-1)
  for (let i = 0; i < n0; i++) { size[i] = s.nodes[i * F + 1] as number; cls[i] = s.nodes[i * F + 2] as number; lbl[i] = s.nodes[i * F + 4] as number }
  const m0 = s.edges.length / 4
  const realFrom = new Int32Array(m0), realTo = new Int32Array(m0)
  for (let e = 0; e < m0; e++) { realFrom[e] = idToIdx.get(s.edges[e * 4]) ?? -1; realTo[e] = idToIdx.get(s.edges[e * 4 + 1]) ?? -1 }
  const root = idToIdx.get(0)!
  // Reachability from <root> over real edges, then orphan roots: unreached nodes with no unreached
  // predecessor; components that are pure cycles get one arbitrary root each.
  const realOutStart = new Int32Array(n0 + 1)
  for (let e = 0; e < m0; e++) if (realFrom[e] >= 0 && realTo[e] >= 0) realOutStart[realFrom[e] + 1]++
  for (let i = 0; i < n0; i++) realOutStart[i + 1] += realOutStart[i]
  const realOut = new Int32Array(realOutStart[n0]); { const c = realOutStart.slice(0, n0); for (let e = 0; e < m0; e++) if (realFrom[e] >= 0 && realTo[e] >= 0) realOut[c[realFrom[e]]++] = realTo[e] }
  const reached = new Uint8Array(n0), work = new Int32Array(n0)
  const flood = (start: number) => { let sp = 0; work[sp++] = start; reached[start] = 1; while (sp) { const v = work[--sp]; for (let q = realOutStart[v]; q < realOutStart[v + 1]; q++) { const w = realOut[q]; if (!reached[w]) { reached[w] = 1; work[sp++] = w } } } }
  flood(root)
  const fromRoot = reached.reduce((a, b) => a + b, 0)
  const indeg = new Int32Array(n0)
  for (let e = 0; e < m0; e++) if (realFrom[e] >= 0 && realTo[e] >= 0 && !reached[realFrom[e]] && !reached[realTo[e]]) indeg[realTo[e]]++
  const orphanRoots: number[] = []
  for (let i = 0; i < n0; i++) if (!reached[i] && indeg[i] === 0) { orphanRoots.push(i); flood(i) }
  for (let i = 0; i < n0; i++) if (!reached[i]) { orphanRoots.push(i); flood(i) }
  // All edges: real ones plus virtual SUPER -> root and SUPER -> each orphan root (type -1).
  const m = m0 + 1 + orphanRoots.length
  const from = new Int32Array(m), to = new Int32Array(m), etype = new Int32Array(m), edata = new Int32Array(m)
  for (let e = 0; e < m0; e++) { from[e] = realFrom[e]; to[e] = realTo[e]; etype[e] = s.edges[e * 4 + 2]; edata[e] = s.edges[e * 4 + 3] }
  from[m0] = SUPER; to[m0] = root; etype[m0] = -1
  orphanRoots.forEach((r, k) => { from[m0 + 1 + k] = SUPER; to[m0 + 1 + k] = r; etype[m0 + 1 + k] = -2 })
  const outStart = new Int32Array(n + 1), inStart = new Int32Array(n + 1)
  for (let e = 0; e < m; e++) if (from[e] >= 0 && to[e] >= 0) { outStart[from[e] + 1]++; inStart[to[e] + 1]++ }
  for (let i = 0; i < n; i++) { outStart[i + 1] += outStart[i]; inStart[i + 1] += inStart[i] }
  const outEdge = new Int32Array(outStart[n]), inFrom = new Int32Array(inStart[n])
  { const oc = outStart.slice(0, n), ic = inStart.slice(0, n); for (let e = 0; e < m; e++) if (from[e] >= 0 && to[e] >= 0) { outEdge[oc[from[e]]++] = e; inFrom[ic[to[e]]++] = from[e] } }
  // Iterative DFS postorder from SUPER.
  const po = new Int32Array(n).fill(-1), order: number[] = []
  const stack = new Int32Array(n + 1), cursor = new Int32Array(n), seen = new Uint8Array(n)
  let sp = 0; stack[sp++] = SUPER; seen[SUPER] = 1; cursor[SUPER] = outStart[SUPER]
  while (sp) {
    const v = stack[sp - 1]
    if (cursor[v] < outStart[v + 1]) { const w = to[outEdge[cursor[v]++]]; if (!seen[w]) { seen[w] = 1; cursor[w] = outStart[w]; stack[sp++] = w } }
    else { po[v] = order.length; order.push(v); sp-- }
  }
  const N = order.length, top0 = po[SUPER]
  const idom = new Int32Array(N).fill(-1); idom[top0] = top0
  const intersect = (a: number, b: number) => { while (a !== b) { while (a < b) a = idom[a]; while (b < a) b = idom[b] } return a }
  let rounds = 0
  for (let changed = true; changed && rounds < 1000; rounds++) {
    changed = false
    for (let k = N - 2; k >= 0; k--) {
      const v = order[k]; let nd = -1
      for (let q = inStart[v]; q < inStart[v + 1]; q++) { const p = po[inFrom[q]]; if (p < 0 || idom[p] < 0) continue; nd = nd < 0 ? p : intersect(p, nd) }
      if (nd >= 0 && idom[k] !== nd) { idom[k] = nd; changed = true }
    }
  }
  const retained = new Float64Array(N)
  for (let k = 0; k < N; k++) retained[k] += size[order[k]]
  for (let k = 0; k < N - 1; k++) if (idom[k] >= 0 && idom[k] !== k) retained[idom[k]] += retained[k]
  // BFS shortest path from SUPER (real root first, so reachable nodes get real paths).
  const parentEdge = new Int32Array(n).fill(-1), dist = new Int32Array(n).fill(-1)
  const queue = new Int32Array(n); let qh = 0, qt = 0; queue[qt++] = SUPER; dist[SUPER] = 0
  while (qh < qt) { const v = queue[qh++]; for (let q = outStart[v]; q < outStart[v + 1]; q++) { const e = outEdge[q], w = to[e]; if (dist[w] < 0) { dist[w] = dist[v] + 1; parentEdge[w] = e; queue[qt++] = w } } }
  const name = (i: number) => i === SUPER ? "⟨super⟩" : `${s.nodeClassNames[cls[i]]}${s.labels[lbl[i]] ? `(${s.labels[lbl[i]].slice(0, 50)})` : ""}`
  const edgeLabel = (e: number) => {
    if (etype[e] === -1) return ""
    if (etype[e] === -2) return "⟨held via Map/Set/WeakMap storage or other unrecorded edge⟩"
    const t = s.edgeTypes[etype[e]]
    return t === "Property" || t === "Variable" ? `${t === "Variable" ? "var " : "."}${s.edgeNames[edata[e]]}` : t === "Index" ? `[${edata[e]}]` : "~"
  }
  const path = (i: number) => { const parts: string[] = []; for (let v = i, d = 0; parentEdge[v] >= 0 && d < depthMax; d++) { const e = parentEdge[v]; parts.push(`${edgeLabel(e)}→${name(to[e])}`); v = from[e] } return parts.reverse().join(" ") }
  const props = (i: number) => { const names: string[] = []; for (let q = outStart[i]; q < outStart[i + 1]; q++) { const e = outEdge[q]; if (etype[e] >= 0 && s.edgeTypes[etype[e]] === "Property") names.push(s.edgeNames[edata[e]]) } return names }
  const byName = (kind: string) => {
    const acc = new Map<string, { all: number; excl: number; targets: number }>(), counted = new Map<string, Set<number>>()
    for (let e = 0; e < m0; e++) {
      if (etype[e] < 0 || s.edgeTypes[etype[e]] !== kind || to[e] < 0 || po[to[e]] < 0) continue
      const nm = s.edgeNames[edata[e]], t = to[e]
      let set = counted.get(nm); if (!set) counted.set(nm, (set = new Set()))
      if (set.has(t)) continue
      set.add(t)
      const a = acc.get(nm) ?? { all: 0, excl: 0, targets: 0 }
      a.all += retained[po[t]]; a.targets++
      if (from[e] >= 0 && po[from[e]] >= 0 && idom[po[t]] === po[from[e]]) a.excl += retained[po[t]]
      acc.set(nm, a)
    }
    return [...acc].sort((a, b) => b[1].excl - a[1].excl || b[1].all - a[1].all).slice(0, nameTop)
      .map(([k, v]) => ({ name: k, exclusiveMB: +(v.excl / 2 ** 20).toFixed(2), allMB: +(v.all / 2 ** 20).toFixed(2), targets: v.targets }))
  }
  // Shape rows: orphan roots (Map/Set storage) and <root>'s own dominated children (JSC hangs WeakMap
  // values, i.e. ephemerons, and other roots directly off <root>), each by class and own property names.
  const shapes = new Map<string, { bytes: number; roots: number; example: number }>()
  const shapeOf = (r: number, via: string) => {
    const p = props(r), sig = `${via} ${name(r)}{${[...new Set(p)].sort().slice(0, 14).join(",")}${p.length > 14 ? ",…" : ""}}`
    const a = shapes.get(sig) ?? { bytes: 0, roots: 0, example: r }; a.bytes += retained[po[r]]; a.roots++; shapes.set(sig, a)
  }
  for (const r of orphanRoots) shapeOf(r, "orphan")
  { const seenChild = new Set<number>(); for (let q = outStart[root]; q < outStart[root + 1]; q++) { const c = to[outEdge[q]]; if (seenChild.has(c) || po[c] < 0 || idom[po[c]] !== po[root]) continue; seenChild.add(c); shapeOf(c, "root") } }
  const ranked = [...Array(N).keys()].filter((k) => k !== top0 && k !== po[root]).sort((a, b) => retained[b] - retained[a]).slice(0, top)
  // Expansions: for each distinct target of a named Variable/Property edge (opts.expand), or each shape
  // root whose own property names include every name in an opts.expandShapes entry, its retained bytes
  // and its children's (child edge name, retained) rows above 0.5% of it.
  const children = (i: number) => {
    const rows: { edge: string; MB: number }[] = []
    for (let q = outStart[i]; q < outStart[i + 1]; q++) { const e = outEdge[q], c = to[e]; if (po[c] < 0 || idom[po[c]] !== po[i]) continue; rows.push({ edge: `${edgeLabel(e)}→${name(c)}`, MB: retained[po[c]] / 2 ** 20 }) }
    const total = retained[po[i]] / 2 ** 20
    return rows.filter((r) => r.MB >= total * 0.005).sort((a, b) => b.MB - a.MB).slice(0, 24).map((r) => ({ ...r, MB: +r.MB.toFixed(3) }))
  }
  const expanded: Record<string, unknown[]> = {}
  const expandNames = new Set((opts as { expand?: string[] }).expand ?? [])
  if (expandNames.size) {
    const seenTarget = new Map<string, Set<number>>()
    for (let e = 0; e < m0; e++) {
      if (etype[e] < 0 || to[e] < 0 || po[to[e]] < 0) continue
      const t = s.edgeTypes[etype[e]]; if (t !== "Variable" && t !== "Property") continue
      const nm = s.edgeNames[edata[e]]; if (!expandNames.has(nm)) continue
      let set = seenTarget.get(nm); if (!set) seenTarget.set(nm, (set = new Set())); if (set.has(to[e])) continue; set.add(to[e])
      ;(expanded[nm] ??= []).push({ MB: +(retained[po[to[e]]] / 2 ** 20).toFixed(3), node: name(to[e]), dominatedByHolder: idom[po[to[e]]] === po[from[e]], props: props(to[e]).slice(0, 20), children: children(to[e]) })
    }
    for (const k of Object.keys(expanded)) (expanded[k] as { MB: number }[]).sort((a, b) => b.MB - a.MB).splice(12)
  }
  for (const want of (opts as { expandShapes?: string[][] }).expandShapes ?? []) {
    const key = `shape{${want.join(",")}}`, rows: unknown[] = []
    const candidates = [...orphanRoots]; for (let q = outStart[root]; q < outStart[root + 1]; q++) candidates.push(to[outEdge[q]])
    const seenC = new Set<number>()
    for (const c of candidates) { if (seenC.has(c) || po[c] < 0) continue; seenC.add(c); const p = new Set(props(c)); if (want.every((w) => p.has(w))) rows.push({ MB: +(retained[po[c]] / 2 ** 20).toFixed(3), node: name(c), props: [...p].slice(0, 20), children: children(c) }) }
    expanded[key] = (rows as { MB: number }[]).sort((a, b) => b.MB - a.MB).slice(0, 12)
  }
  return {
    expanded,
    nodes: n0, edges: m0, rounds, fromRootNodes: fromRoot, orphanRoots: orphanRoots.length,
    totalMB: +(retained[top0] / 2 ** 20).toFixed(1), rootMB: +(retained[po[root]] / 2 ** 20).toFixed(1),
    orphanShapes: [...shapes].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, shapeTop).map(([k, v]) => ({ shape: k, MB: +(v.bytes / 2 ** 20).toFixed(2), roots: v.roots })),
    variables: byName("Variable"), properties: byName("Property"),
    top: ranked.map((k) => { const i = order[k]; return { MB: +(retained[k] / 2 ** 20).toFixed(2), selfKB: +(size[i] / 1024).toFixed(1), node: name(i), idom: name(order[idom[k]]), path: path(i) } }),
  }
}
