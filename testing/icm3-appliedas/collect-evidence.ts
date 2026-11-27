// Author: Associate-Opus (ses_e06e963ecffe95injinxJX8EAL) 2026-11-20T08:24-06:00
// Copies the final gate results from the run root into evidence\ (fixture-only data: synthetic files and summaries,
// loopback fakes, no credentials) and writes evidence\index.json with the builds each result ran on.
//   bun --no-env-file collect-evidence.ts [prefix=final]   (prefix "final" writes evidence\, any other evidence\<prefix>\)
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const ROOT = "C:\\ai-work\\testing\\_test-runs\\icm3-appliedas"
const prefix = process.argv[2] ?? "final"
const out = prefix === "final" ? path.join(import.meta.dir, "evidence") : path.join(import.meta.dir, "evidence", prefix)
mkdirSync(out, { recursive: true })
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"))
const receipt = (i8: string) => {
    const r = json(path.join(ROOT, `packet-${i8}-receipt.json`))
    return { icm_commit: r.icm_commit, origin: String(r.origin).replace(/^copied from .*/, "copied (read-only) from the a6final venue's packet"), hostPin: r.hostPin,
        packet_manifest_sha256: r.packet_manifest_sha256, externalSeal: r.external?.sha256 ?? r.external?.manifestSha256 ?? r.external, verification: r.verification?.passed ?? r.verification }
}
// FX_CORE names the Core the collected gates ran on (default: the first gates' 4b0419e201), as in harness.ts.
const core = json(path.join(ROOT, `source-archive-${(process.env.FX_CORE ?? "4b0419e20180f708193f01b77ee6dd73eb69427b").slice(0, 8)}.json`))
const index: any = {
    core: { commit: core.commit, archiveSha256: core.sha256, archiveBytes: core.bytes, entries: core.entries, materializedSymlinks: core.materializedSymlinks, missingEntries: core.missingEntries },
    packets: Object.fromEntries(readdirSync(ROOT).flatMap((f) => /^packet-([0-9a-f]{8})-receipt\.json$/.exec(f)?.[1] ?? []).map((i8) => [i8, receipt(i8)])),
    gates: [] as any[],
}
for (const gate of ["g6", "g1", "s1", "g4", "g4r", "g4floor", "g5", "m1"]) {
    const label = `${prefix}-${gate}`
    if (!existsSync(path.join(ROOT, "runs", label, "result.json"))) continue
    const r = json(path.join(ROOT, "runs", label, "result.json"))
    writeFileSync(path.join(out, `${gate}.json`), JSON.stringify(r, null, 1) + "\n")
    index.gates.push({ gate, label, verdict: r.verdict, passed: r.checks.filter((c: any) => c.ok).length, total: r.checks.length, started: r.started, finished: r.finished,
        generations: (r.generations ?? []).map((g: any) => ({ generation: g.generation, packet: g.packet, commit: g.packetCommit, placeholders: g.placeholders })),
        remainingProcesses: r.remainingProcesses?.length ?? null, provider: r.providerState ?? null })
}
writeFileSync(path.join(out, "index.json"), JSON.stringify(index, null, 1) + "\n")
console.log(JSON.stringify(index.gates.map((g: any) => `${g.gate} ${g.verdict} ${g.passed}/${g.total}`)))
console.log(JSON.stringify(index.packets).slice(0, 900))
