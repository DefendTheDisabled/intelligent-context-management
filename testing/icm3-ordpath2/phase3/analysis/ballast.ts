// ordpath2 Phase 3 (test-only): static heap ballast shaped like ICM's measured retained state, for the
// empty-owner arm. It discriminates "ICM's cost is its live-heap size re-marked by full collections" from
// "ICM's cost is promotion of medium-lived per-request objects": the ballast is built once and never
// mutated, so it adds live size without adding promotion.
//
// Shapes mirror the live snapshot (snap2, 56651f85): per session, messageRefs.byRef / byRawId
// (string -> string Maps), icmPopulation.seqByMessageId (string -> number Map), outputAuthority.records
// (array of small record objects) and an outputs.revisions journal (object keyed by tool-call ID); per
// process, an o200k-like rank Map (string -> number, 200k entries). Sizes scale with `scale`.
// The session mix is the p50-pw plan's: 45 sessions of 4,400 messages, 5 of 19,800.
export function buildBallast(scale = 1) {
  const sessions: unknown[] = []
  const mix = [...Array(45).fill(4400), ...Array(5).fill(19800)]
  mix.forEach((messages, s) => {
    const n = Math.round(messages * scale)
    const byRef = new Map<string, string>(), byRawId = new Map<string, string>(), seqByMessageId = new Map<string, number>()
    for (let i = 0; i < n; i++) {
      const raw = `msg_${s.toString(36)}${(1e9 + i).toString(36)}ZZballastRawMessageId`
      const ref = `msg${String(i).padStart(4, "0")}`
      byRef.set(`${ref}`, raw); byRawId.set(raw, `${ref}`); seqByMessageId.set(raw, i)
    }
    const records = Array.from({ length: Math.round(n / 4) }, (_, i) => ({ kind: "exact-compress", createdBlockId: i, origin: { messageId: `m${s}_${i}`, part: i % 7 }, ids: [`a${i}`, `b${i}`] }))
    const revisions: Record<string, unknown> = {}
    for (let i = 0; i < Math.round(n / 40); i++) revisions[`toolu_bal${s}_${i}`] = { renderFrom: 0, revisions: [{ source: "prune", representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" } }] }
    sessions.push({ messageRefs: { byRef, byRawId }, icmPopulation: { seqByMessageId }, outputAuthority: { records, outputs: { revisions } } })
  })
  const ranks = new Map<string, number>()
  for (let i = 0; i < 200_000; i++) ranks.set(`tok${i.toString(36)}`, i)
  return { sessions, ranks }
}

// Medium-lived churn: every intervalMs, build ~mbPerTick of small objects and keep only the newest `keep`
// graphs, so each graph lives keep x intervalMs (50 x 200 ms = 10 s, about one session's inter-request
// gap at 5 requests/s across 50 sessions). This mimics per-session last-request retention (ICM's
// Preparation, ~1 MB per session): objects that survive eden collections, are promoted, then die old.
export function startChurn(mbPerTick = 1, keep = 50, intervalMs = 200) {
  const ring: unknown[] = []
  const perObject = 64 // approx bytes per {a, b, c: [..]} object with a short string
  const count = Math.round((mbPerTick * 2 ** 20) / perObject)
  let tick = 0
  const timer = setInterval(() => {
    const t = tick++
    const graph = { frame: Array.from({ length: count }, (_, i) => ({ a: i, b: `r${t}_${i % 997}`, c: [i, t] })) }
    ring.push(graph); if (ring.length > keep) ring.shift()
  }, intervalMs)
  return () => { clearInterval(timer); ring.length = 0 }
}
