// CP-ctx-084 evidence instrument (read-only, numbers only). Classifies every Claude reasoning part in ICM 3.x captures
// by Anthropic's documented prefix check and fits the provider's reading against counted components.
//
// Prefix semantics (https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks,
// "What counts as a change" / "What doesn't count"): a block's prefix is `system`, `tools`, every earlier message, and
// text before the block in its own message. Parsed JSON is compared (key order irrelevant); `cache_control` markers do not
// count; thinking blocks are not compared as content. A block's prefix is recorded from the request that PRODUCED it
// (the previous capture), not from its first replay.
//
// Predecessor condition ("each one you send, apart from the first, must have the same previous thinking block as when
// Claude produced it"): a block's previous thinking block is recorded at production (the nearest earlier reasoning part
// in its own message, else the last reasoning part of the producing request) and compared with the previous reasoning
// part actually sent; the first reasoning part sent in a request is exempt. Blocks are identified by text + signature.
//
// Classes: valid (prefix and predecessor unchanged since production) / invalid (either changed) / unknown (first capture
// of the session, or the producing request is not the previous capture).
//
//   bun billfit2.ts --icm <ICM checkout> --logs <icm log root> [--rows] [--split]
//   bun billfit2.ts --selftest
import { readFileSync, readdirSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { join } from "node:path"
import { createHash } from "node:crypto"

const H = (s: string) => createHash("sha256").update(s).digest("hex")
const DROP_KEYS = new Set(["cacheControl", "cache_control"])
/** Canonical JSON: sorted keys, cache markers removed. */
function canon(v: unknown): string {
    if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]"
    if (v && typeof v === "object") {
        const keys = Object.keys(v as any).filter((k) => !DROP_KEYS.has(k)).sort()
        return "{" + keys.map((k) => JSON.stringify(k) + ":" + canon((v as any)[k])).join(",") + "}"
    }
    return JSON.stringify(v ?? null)
}
const content = (m: any): any[] => (Array.isArray(m?.content) ? m.content : [{ type: "text", text: String(m?.content ?? "") }])
/** A message as compared: role plus non-reasoning parts (thinking blocks are not compared as content). */
const msgKey = (m: any) => canon({ role: m.role, parts: content(m).filter((p: any) => p.type !== "reasoning") })
const headKey = (r: any) => canon({ system: r.system ?? [], tools: r.tools ?? [] })
/** Prefix of part j in message i: system, tools, messages [0, i), and non-reasoning parts of message i before j. */
function prefixes(r: any): { msgPrefix: string[]; partPrefix: (i: number, j: number) => string } {
    const msgs = r.messages ?? []
    const msgPrefix: string[] = [H(headKey(r))]
    for (const m of msgs) msgPrefix.push(H(msgPrefix[msgPrefix.length - 1] + "\u0001" + msgKey(m)))
    const partPrefix = (i: number, j: number) =>
        H(msgPrefix[i] + "\u0002" + canon({ role: msgs[i].role, parts: content(msgs[i]).slice(0, j).filter((p: any) => p.type !== "reasoning") }))
    return { msgPrefix, partPrefix }
}
const blockKey = (p: any) => H(String(p.text ?? "") + "\u0000" + canon(p.providerMetadata?.anthropic?.signature ?? p.providerMetadata ?? ""))
/** A block's identity for the predecessor condition: its signature (thinking is not compared as content), else its text. */
const blockId = (p: any) => { const s = p.providerMetadata?.anthropic?.signature; return s ? "sig:" + H(canon(s)) : "text:" + H(String(p.text ?? "")) }

type Label = "valid" | "invalid" | "unknown"
/** Classify every reasoning part in a sequence of requests (one session). Returns per-request labels. */
export function classify(requests: any[]): { labels: { i: number; j: number; label: Label }[] }[] {
    const recorded = new Map<string, string | "unknown">()
    const recordedPrev = new Map<string, string | null>()
    const reasoningIds = (msgs: any[]) => msgs.flatMap((m: any) => content(m).filter((p: any) => p.type === "reasoning").map(blockId))
    const out: { labels: { i: number; j: number; label: Label }[] }[] = []
    for (let k = 0; k < requests.length; k++) {
        const r = requests[k], msgs = r.messages ?? []
        const { msgPrefix, partPrefix } = prefixes(r)
        const prev = k > 0 ? requests[k - 1] : undefined
        const prevPrefix = prev ? prefixes(prev).msgPrefix : undefined
        const labels: { i: number; j: number; label: Label }[] = []
        let prevSent: string | null = null
        msgs.forEach((m: any, i: number) => content(m).forEach((p: any, j: number) => {
            if (p.type !== "reasoning") return
            const key = blockKey(p)
            const sentBefore = prevSent
            prevSent = blockId(p)
            let rec = recorded.get(key)
            if (rec === undefined) {
                // First appearance. The producing request must be the previous capture, with this block's message
                // appended directly after its messages.
                if (k === 0 || !prev || (prev.messages ?? []).length !== i) rec = "unknown"
                else {
                    // Production prefix: the producing request's system, tools and messages, plus generated parts
                    // before the block in its own message (as first replayed).
                    const prodMsgPrefix = prevPrefix![prevPrefix!.length - 1]
                    rec = H(prodMsgPrefix + "\u0002" + canon({ role: m.role, parts: content(m).slice(0, j).filter((x: any) => x.type !== "reasoning") }))
                    const own = content(m).slice(0, j).filter((x: any) => x.type === "reasoning").map(blockId)
                    const prodAll = reasoningIds(prev!.messages ?? [])
                    recordedPrev.set(key, own.length ? own[own.length - 1] : prodAll.length ? prodAll[prodAll.length - 1] : null)
                }
                recorded.set(key, rec)
            }
            const prevOk = sentBefore === null || recordedPrev.get(key) === sentBefore
            labels.push({ i, j, label: rec === "unknown" ? "unknown" : rec === partPrefix(i, j) && prevOk ? "valid" : "invalid" })
        }))
        out.push({ labels })
    }
    return out
}

if (process.argv.includes("--selftest")) {
    const sys = [{ type: "text", text: "S" }], tools = [{ name: "t", description: "d", input: { a: 1, b: 2 } }]
    const u = (t: string) => ({ role: "user", content: [{ type: "text", text: t }] })
    const a = (think: string, before?: string) => ({ role: "assistant", content: [...(before ? [{ type: "text", text: before }] : []),
        { type: "reasoning", text: think, providerMetadata: { anthropic: { signature: "sig-" + think } } }, { type: "text", text: "ans" }] })
    const req = (messages: any[], over: any = {}) => ({ system: over.system ?? sys, tools: over.tools ?? tools, messages })
    const a3 = (blocks: string[]) => ({ role: "assistant", content: [...blocks.map((b) => ({ type: "reasoning", text: b, providerMetadata: { anthropic: { signature: "sig-" + b } } })), { type: "text", text: "ans" }] })
    const last = (res: ReturnType<typeof classify>) => res[res.length - 1].labels.map((l) => l.label).join(",")
    const cases: [string, any[], string][] = [
        ["unchanged", [req([u("q")]), req([u("q"), a("T"), u("q2")])], "valid"],
        ["earlier user edit", [req([u("q")]), req([u("q"), a("T"), u("q2")]), req([u("Q-EDIT"), a("T"), u("q2")])], "invalid"],
        ["same-message earlier text edit", [req([u("q")]), req([u("q"), a("T", "pre"), u("q2")]), req([u("q"), a("T", "PRE-EDIT"), u("q2")])], "invalid"],
        ["key order only", [req([u("q")]), req([u("q"), a("T"), u("q2")]), req([u("q"), a("T"), u("q2")], { tools: [{ input: { b: 2, a: 1 }, description: "d", name: "t" }] })], "valid"],
        ["cache marker only", [req([u("q")]), req([u("q"), a("T"), u("q2")]), req([{ ...u("q"), content: [{ type: "text", text: "q", cacheControl: { type: "ephemeral" } }] }, a("T"), u("q2")])], "valid"],
        ["earlier thinking content not compared", [req([u("q")]), req([u("q"), a("T1"), u("q2")]), req([u("q"), a("T1"), u("q2"), a("T2"), u("q3")]),
            req([u("q"), { ...a("T1"), content: [{ type: "reasoning", text: "T1-CHANGED", providerMetadata: { anthropic: { signature: "sig-T1" } } }, { type: "text", text: "ans" }] }, u("q2"), a("T2"), u("q3")])], "unknown,valid"],
        ["first capture unknown", [req([u("q"), a("T"), u("q2")])], "unknown"],
        ["tools change between production and first replay", [req([u("q")]), req([u("q"), a("T"), u("q2")], { tools: [{ name: "t", description: "CHANGED", input: { a: 1, b: 2 } }] })], "invalid"],
        ["producer not the previous capture (gap)", [req([u("q")]), req([u("q"), u("x"), a("T"), u("q2")])], "unknown"],
        ["system change after production", [req([u("q")]), req([u("q"), a("T"), u("q2")]), req([u("q"), a("T"), u("q2")], { system: [{ type: "text", text: "S2" }] })], "invalid"],
        ["predecessor: all blocks kept", [req([u("q")]), req([u("q"), a3(["A", "B", "C"]), u("q2")]), req([u("q"), a3(["A", "B", "C"]), u("q2")])], "valid,valid,valid"],
        ["predecessor: oldest removed (allowed)", [req([u("q")]), req([u("q"), a3(["A", "B", "C"]), u("q2")]), req([u("q"), a3(["B", "C"]), u("q2")])], "valid,valid"],
        ["predecessor: middle removed", [req([u("q")]), req([u("q"), a3(["A", "B", "C"]), u("q2")]), req([u("q"), a3(["A", "C"]), u("q2")])], "valid,invalid"],
        ["predecessor: reordered", [req([u("q")]), req([u("q"), a3(["A", "B", "C"]), u("q2")]), req([u("q"), a3(["A", "C", "B"]), u("q2")])], "valid,invalid,invalid"],
        ["predecessor: oldest block (earlier message) removed, allowed", [req([u("q")]), req([u("q"), a("X"), u("q2")]), req([u("q"), a("X"), u("q2"), a("Y"), u("q3")]),
            req([u("q"), { role: "assistant", content: [{ type: "text", text: "ans" }] }, u("q2"), a("Y"), u("q3")])], "valid"],
    ]
    let fail = 0
    for (const [name, history, expect] of cases) {
        const got = last(classify(history))
        const ok = got === expect
        if (!ok) fail++
        console.log(`${ok ? "PASS" : "FAIL"} ${name}: expected ${expect}, got ${got}`)
    }
    console.log(fail ? `SELFTEST FAILED ${fail}` : "SELFTEST PASS")
    process.exit(fail ? 1 : 0)
}

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined }
const icm = arg("icm")!, logs = arg("logs")!
const fam = await import(pathToFileURL(join(icm, "lib/accounting/claude-utok-all-family.ts")).href)
const ctr = fam.loadClaudeUtokV5OpusCounterSync()
const cache = new Map<string, number>()
const count = (t: string) => { if (!t) return 0; let n = cache.get(t); if (n === undefined) { n = ctr.count(t); if (t.length > 200) cache.set(t, n) } return n }
const asText = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v ?? ""))
const isNotice = (x: string) => /^\s*(<notice producer=|<sams:|<isc:notice|<icm-id>|ICM \u00b7|\[Compressed conversation section\])/.test(x)

type Row = { s: string; k: string; y: number; F: number; Cn: number; Ov: number; Sve: number; Svc: number; Si: number; Su: number; So: number; carry: number; postApp: boolean }
const rows: Row[] = []
const ctxDir = join(logs, "context")
for (const session of readdirSync(ctxDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
    const dir = join(ctxDir, session)
    const keys = readdirSync(dir).filter((f) => f.endsWith(".json")).sort()
    if (keys.length < 3) continue
    const lines: { ts: number; text: string }[] = []
    for (const d of readdirSync(join(logs, "daily"), { withFileTypes: true }).filter((e) => e.isDirectory()))
        for (const f of readdirSync(join(logs, "daily", d.name)).filter((f) => f.includes(session) && f.endsWith(".log")))
            for (const l of readFileSync(join(logs, "daily", d.name, f), "utf8").split(/\r?\n/)) { const ts = Date.parse(l.slice(0, 24)); if (!isNaN(ts)) lines.push({ ts, text: l }) }
    lines.sort((a, b) => a.ts - b.ts)
    const proj = lines.filter((l) => l.text.includes("Overflow projection |")).map((l) => ({ ts: l.ts, base: Number(/baseTokens=(\d+)/.exec(l.text)?.[1]),
        carry: Number(/reasoningCarry=(\d+)/.exec(l.text)?.[1] ?? 0), F: Number(/projectedTokens=(\d+)/.exec(l.text)?.[1]) }))
    const apps = lines.filter((l) => /Queue executed \|/.test(l.text)).map((l) => l.ts)
    const brk = lines.filter((l) => /Queue executed \||Instruction refresh \||Overflow withholding applied/.test(l.text)).map((l) => l.ts)
    const requests = keys.map((k) => JSON.parse(readFileSync(join(dir, k), "utf8")).request)
    const claude = requests.some((r) => (r.messages ?? []).some((m: any) => content(m).some((p: any) => p.type === "reasoning" && p.providerMetadata?.anthropic)))
    if (!claude) continue
    const labels = classify(requests)
    const caps = requests.map((r, idx) => {
        const msgs = r.messages ?? []
        let lastUser = -1
        msgs.forEach((m: any, i: number) => { if (m.role === "user" && content(m).some((p: any) => p.type === "text" && !isNotice(String(p.text ?? "")))) lastUser = i })
        const lab = new Map(labels[idx].labels.map((l) => [`${l.i}:${l.j}`, l.label]))
        let Cn = count((r.system ?? []).map((s: any) => s.text ?? "").join("\n")) + ((r.tools ?? []).length ? count(JSON.stringify(r.tools)) : 0)
        let Sve = 0, Svc = 0, Si = 0, Su = 0
        const asst: { vis: number; s: number }[] = []
        msgs.forEach((m: any, i: number) => {
            let vis = 0, s = 0
            content(m).forEach((p: any, j: number) => {
                if (p.type === "reasoning") {
                    const n = count(String(p.text ?? "")); s += n
                    const l = lab.get(`${i}:${j}`)
                    if (l === "valid") { if (i < lastUser) Sve += n; else Svc += n } else if (l === "invalid") Si += n; else Su += n
                } else if (p.type === "text") { const n = count(String(p.text ?? "")); Cn += n; if (m.role === "assistant") vis += n }
                else if (p.type === "tool-call") { const n = count(asText(p.input)); Cn += n; vis += n }
                else if (p.type === "tool-result") Cn += count(asText(p.result?.value ?? p.result))
            })
            Cn += 4
            asst.push(m.role === "assistant" ? { vis, s } : { vis: 0, s: 0 })
        })
        return { k: keys[idx], t: Date.parse(keys[idx].replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.json$/, "T$1:$2:$3.$4Z")), Cn, Sve, Svc, Si, Su, msgs: msgs.map((m: any) => canon(m)), asst }
    })
    for (let i = 0; i + 1 < caps.length; i++) {
        const a = caps[i], b = caps[i + 1]
        const next = proj.find((p) => p.ts > a.t + 60)
        if (!next || !(next.base > 0) || next.ts > b.t + 60) continue
        if (brk.some((x) => x > a.t && x < next.ts)) continue
        let same = 0
        while (same < a.msgs.length && same < b.msgs.length && a.msgs[same] === b.msgs[same]) same++
        if (same < a.msgs.length) continue
        let Ov = 0, So = 0
        for (let j = same; j < b.msgs.length; j++) { Ov += b.asst[j].vis; So += b.asst[j].s }
        rows.push({ s: session, k: a.k.slice(11, 23), y: next.base, F: proj.find((p) => Math.abs(p.ts - a.t) <= 60)?.F ?? -1, Cn: a.Cn, Ov,
            Sve: a.Sve, Svc: a.Svc, Si: a.Si, Su: a.Su, So, carry: next.carry, postApp: i > 0 && apps.some((x) => x > caps[i - 1].t && x <= a.t + 60) })
    }
}
// fixed-effects OLS
const split = process.argv.includes("--split")
const names = split ? ["CnOv", "Sve", "Svc", "Si", "Su", "So"] : ["CnOv", "Sv", "Si", "Su", "So"]
const X = (r: Row) => split ? [r.Cn + r.Ov, r.Sve, r.Svc, r.Si, r.Su, r.So] : [r.Cn + r.Ov, r.Sve + r.Svc, r.Si, r.Su, r.So]
const by = new Map<string, Row[]>()
for (const r of rows) (by.get(r.s) ?? by.set(r.s, []).get(r.s)!).push(r)
const Xd: number[][] = [], yd: number[] = []
for (const [, rs] of by) {
    if (rs.length < 2) continue
    const mx = names.map((_, j) => rs.reduce((acc, r) => acc + X(r)[j], 0) / rs.length), my = rs.reduce((acc, r) => acc + r.y, 0) / rs.length
    for (const r of rs) { Xd.push(X(r).map((v, j) => v - mx[j])); yd.push(r.y - my) }
}
const p = names.length
const A = Array.from({ length: p }, () => Array(2 * p).fill(0)), b = Array(p).fill(0)
for (let i = 0; i < Xd.length; i++) for (let u = 0; u < p; u++) { b[u] += Xd[i][u] * yd[i]; for (let v = 0; v < p; v++) A[u][v] += Xd[i][u] * Xd[i][v] }
for (let i = 0; i < p; i++) A[i][p + i] = 1
for (let c = 0; c < p; c++) {
    let piv = c; for (let r = c + 1; r < p; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r
    ;[A[c], A[piv]] = [A[piv], A[c]]
    const d = A[c][c]; if (Math.abs(d) < 1e-9) continue
    for (let j = 0; j < 2 * p; j++) A[c][j] /= d
    for (let r = 0; r < p; r++) if (r !== c) { const f = A[r][c]; for (let j = 0; j < 2 * p; j++) A[r][j] -= f * A[c][j] }
}
const inv = A.map((row) => row.slice(p)), beta = inv.map((row) => row.reduce((acc, v, j) => acc + v * b[j], 0))
let rss = 0
for (let i = 0; i < Xd.length; i++) { const e = yd[i] - Xd[i].reduce((acc, v, j) => acc + v * beta[j], 0); rss += e * e }
const s2 = rss / Math.max(1, Xd.length - p - by.size)
const coef = Object.fromEntries(names.map((n, i) => [n, { b: +beta[i].toFixed(4), se: +Math.sqrt(s2 * inv[i][i]).toFixed(4) }]))
const cc = rows.filter((r) => r.So > 0)
const tot = (k: keyof Row) => rows.reduce((acc, r) => acc + (r[k] as number), 0)
const pairs = (post: boolean) => {
    const sel = rows.filter((r) => r.postApp === post && r.F > 0)
    const errs = sel.map((r) => (r.F - (r.y - beta[0] * r.Ov)) / (r.y - beta[0] * r.Ov))
    return { n: sel.length, under: errs.filter((e) => e < 0).length, worse1pct: errs.filter((e) => e < -0.01).length, worstPct: +(100 * Math.min(0, ...errs)).toFixed(2) }
}
console.log(JSON.stringify({ rows: rows.length, sessions: by.size, coef, residualSD: Math.round(Math.sqrt(s2)),
    totals: { Sve: tot("Sve"), Svc: tot("Svc"), Si: tot("Si"), Su: tot("Su"), So: tot("So") },
    carryCheck: { n: cc.length, ratio: +(cc.reduce((a, r) => a + r.carry, 0) / cc.reduce((a, r) => a + r.So, 0)).toFixed(3) },
    anchored: pairs(false), postApplication: pairs(true) }))
if (process.argv.includes("--rows")) for (const r of rows) console.log(JSON.stringify(r))
