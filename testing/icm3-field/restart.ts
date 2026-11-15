// Read-only, numbers only. Compares the last capture before a restart with the first after it for one session:
// system/tools hashes, how much of the message prefix is byte-identical, and reasoning text counts. Then pairs every
// post-restart capture with its projection (baseTokens) and the next projection's baseTokens.
//   bun restart.ts --icm <ICM checkout> --logs <icm log root> --session <id> --at <capture-name prefix of restart>
import { readFileSync, readdirSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { join } from "node:path"
import { createHash } from "node:crypto"
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined }
const icm = arg("icm")!, logs = arg("logs")!, session = arg("session")!, at = arg("at")!
const fam = await import(pathToFileURL(join(icm, "lib/accounting/claude-utok-all-family.ts")).href)
const ctr = fam.loadClaudeUtokV5OpusCounterSync()
const count = (t: string) => (t ? ctr.count(t) : 0)
// Canonical comparison (prefix-check semantics): parsed JSON with sorted keys, cache markers removed.
const DROP = new Set(["cacheControl", "cache_control"])
const canon = (v: unknown): string => Array.isArray(v) ? "[" + v.map(canon).join(",") + "]" : v && typeof v === "object"
    ? "{" + Object.keys(v as any).filter((k) => !DROP.has(k)).sort().map((k) => JSON.stringify(k) + ":" + canon((v as any)[k])).join(",") + "}" : JSON.stringify(v ?? null)
const h = (v: unknown) => createHash("sha256").update(canon(v)).digest("hex").slice(0, 12)
const dir = join(logs, "context", session)
const keys = readdirSync(dir).filter((f) => f.endsWith(".json")).sort()
const pre = keys.filter((k) => k < at), post = keys.filter((k) => k >= at)
const load = (k: string) => JSON.parse(readFileSync(join(dir, k), "utf8"))
const A = load(pre.at(-1)!), B = load(post[0])
const ra = A.request, rb = B.request
const ma = ra.messages ?? [], mb = rb.messages ?? []
let same = 0
while (same < ma.length && same < mb.length && JSON.stringify(ma[same]) === JSON.stringify(mb[same])) same++
const firstDiff = same < ma.length ? { role: ma[same]?.role, a: h(ma[same]), b: h(mb[same]), aTypes: (ma[same]?.content ?? []).map((p: any) => p.type).join("+"), bTypes: (mb[same]?.content ?? []).map((p: any) => p.type).join("+") } : null
const reasoning = (msgs: any[], from = 0, to = msgs.length) => { let n = 0; for (let i = from; i < to; i++) for (const p of msgs[i]?.content ?? []) if (p.type === "reasoning") n += count(String(p.text ?? "")); return n }
const sysText = (r: any) => (r.system ?? []).map((s: any) => s.text ?? "").join("\n")
console.log(JSON.stringify({ session, lastPre: pre.at(-1), firstPost: post[0],
    systemSame: h(sysText(ra)) === h(sysText(rb)), systemTokens: [count(sysText(ra)), count(sysText(rb))],
    toolsSame: h(ra.tools) === h(rb.tools), toolCount: [(ra.tools ?? []).length, (rb.tools ?? []).length],
    msgs: [ma.length, mb.length], identicalPrefixMsgs: same, firstDiff,
    reasoningPre: reasoning(ma), reasoningPostSamePrefix: reasoning(mb, 0, same) }))
// projection pairing after restart
const lines: { ts: number; text: string }[] = []
for (const d of readdirSync(join(logs, "daily"), { withFileTypes: true }).filter((e) => e.isDirectory()))
    for (const f of readdirSync(join(logs, "daily", d.name)).filter((f) => f.includes(session) && f.endsWith(".log")))
        for (const l of readFileSync(join(logs, "daily", d.name, f), "utf8").split(/\r?\n/)) { const ts = Date.parse(l.slice(0, 24)); if (!isNaN(ts)) lines.push({ ts, text: l }) }
lines.sort((a, b) => a.ts - b.ts)
const proj = lines.filter((l) => l.text.includes("Overflow projection |")).map((l) => ({ ts: l.ts, base: Number(/baseTokens=(\d+)/.exec(l.text)?.[1]), projected: Number(/projectedTokens=(\d+)/.exec(l.text)?.[1]) }))
const brk = lines.filter((l) => /Queue executed \||Instruction refresh \||Post-management baseline/.test(l.text)).map((l) => l.ts)
for (const k of [pre.at(-2), pre.at(-1), ...post].filter(Boolean) as string[]) {
    const t = Date.parse(k.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.json$/, "T$1:$2:$3.$4Z"))
    const mine = proj.find((p) => Math.abs(p.ts - t) <= 60)
    const next = proj.find((p) => p.ts > t + 60)
    const broken = next ? brk.some((b) => b > t && b < next.ts) : true
    const r = load(k).request
    let C = 0
    for (const s of r.system ?? []) if (s.type === "text") C += count(s.text)
    if ((r.tools ?? []).length) C += count(JSON.stringify(r.tools))
    let R = 0
    for (const m of r.messages ?? []) for (const p of m.content ?? []) {
        if (p.type === "text") C += count(String(p.text ?? ""))
        else if (p.type === "reasoning") { const n = count(String(p.text ?? "")); C += n; R += n }
        else if (p.type === "tool-call") C += count(typeof p.input === "string" ? p.input : JSON.stringify(p.input ?? ""))
        else if (p.type === "tool-result") { const v = p.result?.value ?? p.result; C += count(typeof v === "string" ? v : JSON.stringify(v ?? "")) }
    }
    C += 4 * (r.messages ?? []).length
    console.log(JSON.stringify({ k: k.slice(11, 23), side: k < at ? "pre" : "post", F: mine?.projected ?? null, base: mine?.base ?? null, C, reasoning: R,
        nextBase: next && !broken ? next.base : null }))
}
