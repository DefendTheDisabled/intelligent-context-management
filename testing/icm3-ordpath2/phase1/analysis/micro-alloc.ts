// Author: Partner-Opus 2026-11-07T01:10-06:00
// ordpath2 Phase 1: CPU time and bytes allocated per call of ICM's per-request builders on one real final request
// (an A4 snapshot of Core's LLMRequest). Runs ICM source from the worktree; no product edit. Allocation is the
// JSC heap delta across ONE call with no collection inside it (checked by bun:jsc heapStats / GC log markers).
// Usage: bun run micro-alloc.ts <worktree> <snapshot.json>   Test-only.
import { readFileSync, writeSync } from "node:fs"
import { fullGC, heapStats } from "bun:jsc"
import path from "node:path"

const [worktree, snapshot] = process.argv.slice(2)
const lib = (p: string) => path.join(worktree, "lib", p)
const { canonicalCountingView, policyAnchor } = await import(lib("host/v2/canonical-counting.ts"))
const { applicationPartition } = await import(lib("host/v2/application-accounting.ts"))
const { icmLabelTemplate } = await import(lib("host/v2/labels.ts"))
const request = JSON.parse(readFileSync(snapshot, "utf8"))
const template = icmLabelTemplate({ tools: { settings: { protectedTools: [] }, compress: { permission: "allow" } } } as never)
const sessionID = "ses_micro"
const assistants = request.messages.filter((m: { role: string; id?: string }) => m.role === "assistant" && m.id)
const reading = { assistantMessageID: assistants.at(-1).id, revision: 1, seq: 1, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }

const cases: Record<string, () => unknown> = {
  "canonicalCountingView (policy anchor, template)": () => canonicalCountingView(request, reading as never, policyAnchor, undefined, { sessionID, template }),
  "canonicalCountingView (no template)": () => canonicalCountingView(request, reading as never, policyAnchor, undefined, { sessionID }),
  "JSON.stringify(final request)": () => JSON.stringify(request),
}
const view = canonicalCountingView(request, reading as never, policyAnchor, undefined, { sessionID, template })
cases["applicationPartition(view.messages, reading)"] = () => applicationPartition(view.messages, reading as never)

// Positive control for the allocation instrument: 1 MiB of fresh strings in 2,048 objects per call (~1.1 MiB+).
cases["control: 2,048 objects x 512-char string"] = () => { const out = []; for (let i = 0; i < 2048; i++) out.push({ i, s: "x".repeat(511) + String.fromCharCode(97 + (i % 26)) }); return out }
console.log(JSON.stringify({ messages: request.messages.length, viewMessages: view.messages.length, bytes: readFileSync(snapshot).length }))
// Allocation: CALLS calls between markers; the GC log's "bytes allocated this cycle" lines inside are summed outside.
const CALLS = 100
for (const [name, fn] of Object.entries(cases)) {
  fullGC()
  writeSync(2, `ALLOC_START ${name}\n`)
  for (let i = 0; i < CALLS; i++) void fn()
  writeSync(2, `ALLOC_END\n`)
}
for (const [name, fn] of Object.entries(cases)) {
  for (let i = 0; i < 5; i++) fn() // warm
  const times: number[] = [], allocs: number[] = []
  for (let i = 0; i < 15; i++) {
    fullGC()
    const before = heapStats().heapSize
    writeSync(2, `MICRO_START ${name}\n`)
    const t = performance.now()
    const kept = fn()
    const ms = performance.now() - t
    writeSync(2, `MICRO_END\n`)
    const after = heapStats().heapSize
    times.push(ms); allocs.push(after - before)
    void kept
  }
  times.sort((a, b) => a - b); allocs.sort((a, b) => a - b)
  console.log(JSON.stringify({ name, ms: { p50: +times[7].toFixed(2), min: +times[0].toFixed(2) }, allocatedMB: { p50: +(allocs[7] / 2 ** 20).toFixed(2), min: +(allocs[0] / 2 ** 20).toFixed(2) } }))
}
