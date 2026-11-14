// CP-ctx-084 T-6, guard-level field replay (read-only, numbers only).
// Author: Partner-Opus 2026-11-13T21:35-06:00
//
// For each named ICM 3.x application, this script:
//   - reads the production debug log: the last `Overflow projection` before the application (figure, base, growth),
//     its `Queue executed` raw pre/post deltas, and the first projection after it, which is the post-application
//     figure the 169f92d8 code installed;
//   - reads the route from the capture before the application (`request.model`);
//   - takes R, the reasoning removed by the application, as the multiset difference of reasoning texts between the
//     captures either side of it, counted with the route's own counter (removed.ts's measure);
//   - runs THE CANDIDATE'S `guardRemovalApplication` twice on that removal accounting: credit on (pre-change
//     behaviour) and the candidate policy (`!omitsReasoningCredit(route)`);
//   - reports the candidate's post-application figure (the logged one, moved by the guard's change in debit) against
//     the CP's estimated provider input for that request (next reading - 1.006 x counted visible output, from CP
//     section 2.3).
//
// LIMIT: this replays the candidate's guard and policy on logged quantities. It does not re-price the views. The
// removal accounting is rebuilt from the logged raw deltas and the measured R: pre removed = {ordinary: rawPre - R,
// reasoning: R}, post removed = {ordinary: rawPost}, additions 0. Additions do not change the guard's debit while
// the guard is uncontradicted; the script reports whether it was.
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { guardRemovalApplication } from "../../lib/accounting/removal-guard"
import { omitsReasoningCredit } from "../../lib/messages/reasoning-credit"
import { loadClaudeUtokV5OpusCounterSync } from "../../lib/accounting/claude-utok-all-family"

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined }
const logs = arg("logs") ?? "C:/ai-work/DTD/home/config/opencode/logs/icm"
// CP-ctx-084 section 2.3: the four v2 events (first application in each session) and the estimated input the CP
// recorded for the request after each (instrument billfit2/removed, outer 1517f33).
const EVENTS: { session: string; at: string; estimatedInput: number }[] = [
    { session: "ses_e42603918fferTKxxLdkpItjV9", at: "2026-11-13T21:53:22", estimatedInput: 449_559 },
    { session: "ses_e70ab8da3ffeaRAKojzcK7k84N", at: "2026-11-13T22:26:41", estimatedInput: 316_703 },
    { session: "ses_e8e39c76cffekR0xcNms0igpSN", at: "2026-11-13T22:39:18", estimatedInput: 308_394 },
    { session: "ses_e9fdcfe14ffeRfmKXjTbRXPevC", at: "2026-11-13T22:00:09", estimatedInput: 174_242 },
]
const counter = loadClaudeUtokV5OpusCounterSync()
const field = (line: string, name: string) => { const m = new RegExp(`\\b${name}=(-?\\d+)`).exec(line); return m ? Number(m[1]) : NaN }
const rows: unknown[] = []
for (const event of EVENTS) {
    const lines: { ts: number; text: string }[] = []
    for (const d of readdirSync(join(logs, "daily"), { withFileTypes: true }).filter((e) => e.isDirectory()))
        for (const f of readdirSync(join(logs, "daily", d.name)).filter((f) => f.includes(event.session) && f.endsWith(".log")))
            for (const l of readFileSync(join(logs, "daily", d.name, f), "utf8").split(/\r?\n/)) { const ts = Date.parse(l.slice(0, 24)); if (!isNaN(ts)) lines.push({ ts, text: l }) }
    lines.sort((a, b) => a.ts - b.ts)
    const target = Date.parse(event.at + "Z")
    const exec = lines.find((l) => /Queue executed \|/.test(l.text) && Math.abs(l.ts - target) < 2000)
    if (!exec) { rows.push({ session: event.session.slice(4, 12), error: "no Queue executed line" }); continue }
    const projections = lines.filter((l) => /Overflow projection \|/.test(l.text))
    const before = [...projections].reverse().find((l) => l.ts < exec.ts), after = projections.find((l) => l.ts > exec.ts)
    if (!before || !after) { rows.push({ session: event.session.slice(4, 12), error: "no projection pair" }); continue }
    const dir = join(logs, "context", event.session)
    const keys = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((k) => ({ k, t: Date.parse(k.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.json$/, "T$1:$2:$3.$4Z")) }))
    const capBefore = [...keys].reverse().find((x) => x.t < exec.ts), capAfter = keys.find((x) => x.t > exec.ts)
    if (!capBefore || !capAfter) { rows.push({ session: event.session.slice(4, 12), error: "no capture pair" }); continue }
    const request = (k: string) => JSON.parse(readFileSync(join(dir, k), "utf8")).request
    const reqBefore = request(capBefore.k)
    const reasoning = (r: any) => (r.messages ?? []).flatMap((m: any) => (m.content ?? []).filter((p: any) => p.type === "reasoning" && p.text).map((p: any) => String(p.text)))
    const remaining = new Map<string, number>()
    for (const t of reasoning(request(capAfter.k))) remaining.set(t, (remaining.get(t) ?? 0) + 1)
    let R = 0
    for (const t of reasoning(reqBefore)) { const n = remaining.get(t) ?? 0; if (n > 0) remaining.set(t, n - 1); else R += counter.count(t) }
    const route = { providerID: String(reqBefore.model?.provider ?? ""), modelID: String(reqBefore.model?.id ?? "") }
    const rawPre = field(exec.text, "preAnchorDelta"), rawPost = field(exec.text, "postAnchorDelta")
    const base = field(before.text, "baseTokens"), growth = field(before.text, "postReadingGrowth")
    const figureBefore = field(before.text, "nextRequestEstimate"), figureAfter = field(after.text, "nextRequestEstimate")
    const accounting = {
        pre: { removed: { ordinary: rawPre - R, reasoning: R, framing: 0 }, added: 0 },
        post: { removed: { ordinary: rawPost, reasoning: 0, framing: 0 }, added: 0 },
    }
    const old = guardRemovalApplication(base, growth, accounting as any)
    const policy = !omitsReasoningCredit(route as any)
    const candidate = guardRemovalApplication(base, growth, accounting as any, undefined, undefined, { creditReasoning: policy })
    const shift = (old.preDelta + old.postDelta) - (candidate.preDelta + candidate.postDelta)
    const figureCandidate = figureAfter + shift
    rows.push({
        session: event.session.slice(4, 12), at: event.at, route: `${route.providerID}/${route.modelID}`,
        omitsReasoningCredit: !policy, removedReasoning: R,
        logged: { figureBefore, base, growth, rawPre, rawPost, figureAfter },
        calibration: { oldGuardDebit: old.preDelta + old.postDelta, rawTotal: rawPre + rawPost, oldDegraded: old.degraded, oldWithheld: old.withheldCredit,
            figureBeforeMinusRaw: figureBefore - rawPre - rawPost, loggedAfterResidual: figureAfter - (figureBefore - rawPre - rawPost) },
        candidate: { guardDebit: candidate.preDelta + candidate.postDelta, degraded: candidate.degraded, withheld: candidate.withheldCredit, shift, figure: figureCandidate },
        estimatedInput: event.estimatedInput, oldMinusInput: figureAfter - event.estimatedInput, candidateMinusInput: figureCandidate - event.estimatedInput,
        holds: figureCandidate >= event.estimatedInput,
    })
}
for (const row of rows) console.log(JSON.stringify(row))
