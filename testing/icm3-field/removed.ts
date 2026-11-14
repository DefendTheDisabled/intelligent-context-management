// Read-only, numbers only: for each applied queue in an ICM 3.x session, reasoning summary tokens present in the last
// capture before the application and absent from the first capture after it (multiset of reasoning texts).
import { readFileSync, readdirSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { join } from "node:path"
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined }
const icm = arg("icm")!, logs = arg("logs")!
const fam = await import(pathToFileURL(join(icm, "lib/accounting/claude-utok-all-family.ts")).href)
const ctr = fam.loadClaudeUtokV5OpusCounterSync()
for (const session of (arg("sessions") ?? "").split(",")) {
    const lines: { ts: number; text: string }[] = []
    for (const d of readdirSync(join(logs, "daily"), { withFileTypes: true }).filter((e) => e.isDirectory()))
        for (const f of readdirSync(join(logs, "daily", d.name)).filter((f) => f.includes(session) && f.endsWith(".log")))
            for (const l of readFileSync(join(logs, "daily", d.name, f), "utf8").split(/\r?\n/)) { const ts = Date.parse(l.slice(0, 24)); if (!isNaN(ts)) lines.push({ ts, text: l }) }
    const apps = lines.filter((l) => /Queue executed \|/.test(l.text)).map((l) => l.ts)
    const dir = join(logs, "context", session)
    const keys = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((k) => ({ k, t: Date.parse(k.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.json$/, "T$1:$2:$3.$4Z")) }))
    const texts = (k: string) => { const r = JSON.parse(readFileSync(join(dir, k), "utf8")).request; const out: string[] = []; for (const m of r.messages ?? []) for (const p of m.content ?? []) if (p.type === "reasoning" && p.text) out.push(String(p.text)); return out }
    for (const at of apps) {
        const before = [...keys].reverse().find((x) => x.t < at), after = keys.find((x) => x.t > at)
        if (!before || !after) continue
        const a = new Map<string, number>(); for (const t of texts(after.k)) a.set(t, (a.get(t) ?? 0) + 1)
        let removed = 0, kept = 0
        for (const t of texts(before.k)) { const n = a.get(t) ?? 0; if (n > 0) { a.set(t, n - 1); kept += ctr.count(t) } else removed += ctr.count(t) }
        console.log(JSON.stringify({ session: session.slice(4, 12), at: new Date(at).toISOString().slice(11, 19), before: before.k.slice(11, 23), after: after.k.slice(11, 23), removedReasoning: removed, keptReasoning: kept }))
    }
}
