// Author: Partner-Opus 2026-11-09T02:55-06:00
// M3d converter trial: one content-free summary from the venue's result files (tier1.json, native result files,
// candidates.json, unsettled-census.json, sample.json). Counts, codes and session IDs only.
//   node tests/instruments/icm3-converter-trial-summary.mjs <venue> <out.json>
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const [venue, out] = process.argv.slice(2)
const read = (p) => JSON.parse(readFileSync(join(venue, p), "utf8"))
const tier1 = read("tier1.json"), native = read("native/result-native.json"), sample = read("sample.json")
const f868 = existsSync(join(venue, "native-f868/result-native.json")) ? read("native-f868/result-native.json") : null
const candidates = read("candidates.json"), unsettled = read("unsettled-census.json")
const byId = new Map(sample.sessions.map((s) => [s.id, s]))
const sessions = tier1.sessions.map((t) => {
    const n = native.sessions[t.session] ?? {}
    const nFix = f868?.sessions?.[t.session]
    const p = n.presentation
    const failedNative = native.failed.filter((id) => id.includes(t.session) && !(nFix && id.endsWith("dry-run-matches-tier1")))
    return {
        session: t.session, child: t.child, agent: t.agent, messages: t.v1.messages, parts: t.v1.parts, sidecar: t.v1.sidecar, copyBytes: byId.get(t.session)?.copyBytes ?? null,
        tier1: { dryRun: t.dryRun.status ?? t.dryRun.error, refusal: t.dryRun.code ?? null, apply: t.apply.status ?? t.apply.error,
            checks: Object.keys(t.checks).length, checksFailed: Object.entries(t.checks).filter(([, c]) => !c.pass).map(([k]) => k),
            labels: t.checks["labels-keep-v1-numbering"]?.detail?.labelled ?? null, omitted: t.checks["omitted-rows-equal-v1"]?.detail?.expected ?? null,
            activeBlocks: t.checks["active-blocks-equal-v1"]?.detail?.expected ?? null, receipts: t.checks["receipts-are-unnumbered-notes"]?.detail?.receipts ?? null,
            managedForms: t.checks["managed-forms-equal-v1"]?.detail?.managed ?? null, regions: t.checks["regions-travel"]?.detail ?? null,
            exactRecords: t.checks["direct-selection-is-v1-D"]?.detail?.exactRecords ?? null, readingBinding: t.dryRun.summary?.readingBinding ?? null },
        native: { hostRowsEqual: n.host?.rows === n.host?.tier1Rows, notes: n.host?.notes ?? null, packetEqualsTier1: n.extract?.equalsTier1 ?? null,
            dryRun: nFix?.dryRun?.status ?? n.dryRun?.status ?? null, refusal: nFix?.dryRun?.refusal ?? n.dryRun?.refusal ?? null, apply: n.apply?.status ?? null,
            reimport: n.reapply?.refusal ?? null,
            probe: p ? { labelled: p.wanted, v1Unlabelled: p.v1Unlabelled, missing: p.missing, gained: p.gained, omittedShown: p.omittedShown,
                blocks: p.blocksWanted, blockDiff: p.blockDiff.length, newRowIsV1LastPlusOne: p.newLabel === p.expectedNewLabel, receiptLeaks: p.receiptLeaks, leakControl: p.leakControl,
                requestBytes: n.probe.bytes, requestTokens: n.probe.counted } : null,
            checksFailed: failedNative },
        residuals: t.residuals.filter((r) => r.count > 0),
    }
})
const sum = (f) => sessions.reduce((a, s) => a + (f(s) ?? 0), 0)
const summary = {
    schema: "icm3-converter-trial-summary-v1", at: new Date().toISOString(), host: tier1.host, oraclePin: tier1.oraclePin, icm: "common 23c6846d (product code; instruments on agent/icm3-trial)",
    window: { days: candidates.days, sidecars: candidates.sidecarsInWindow, managed: unsettled.managedSessions,
        legacyFloorSidecars: candidates.sessions.filter((s) => s.legacyFloor > 0).length,
        historicalV6Sidecars: candidates.sessions.filter((s) => (s.recordKinds ?? []).includes("recorded-v6-exact-compress")).length,
        regionSidecars: candidates.sessions.filter((s) => s.regions > 0).length,
        notSettledCensus: unsettled.totals },
    totals: {
        sessions: sessions.length, copyBytes: sum((s) => s.copyBytes),
        tier1DryRunClean: sessions.filter((s) => s.tier1.dryRun === "dry-run" && !s.residuals.some((r) => r.kind === "loss")).length,
        tier1Applied: sessions.filter((s) => s.tier1.apply === "applied").length,
        tier1AllChecksPass: sessions.filter((s) => s.tier1.apply === "applied" && s.tier1.checksFailed.length === 0).length,
        refused: sessions.filter((s) => s.tier1.dryRun === "refused").map((s) => ({ session: s.session, code: s.tier1.refusal })),
        nativeApplied: sessions.filter((s) => s.native.apply === "APPLIED").length,
        nativeAllChecksPass: sessions.filter((s) => s.native.checksFailed.length === 0).length,
        compared: { labels: sum((s) => s.native.probe?.labelled), v1Unlabelled: sum((s) => s.native.probe?.v1Unlabelled), omitted: sum((s) => s.tier1.omitted),
            activeBlocks: sum((s) => s.tier1.activeBlocks), receiptNotes: sum((s) => s.native.notes), managedForms: sum((s) => s.tier1.managedForms),
            regionRevisionKeys: sum((s) => s.tier1.regions?.packetRegions), exactRecords: sum((s) => s.tier1.exactRecords),
            readingBindingsCarried: sessions.filter((s) => s.tier1.readingBinding === true).length },
        residuals: Object.fromEntries(["regions-not-placeable", "reading-binding-not-carried", "floor-summary-shown"].map((code) =>
            [code, sum((s) => s.residuals.find((r) => r.code === code)?.count)])),
        byDesign: Object.fromEntries([...new Set(sessions.flatMap((s) => s.residuals.filter((r) => r.kind === "by-design").map((r) => r.code)))].map((code) =>
            [code, sum((s) => s.residuals.find((r) => r.code === code)?.count)])),
    },
    migration: { first: native.migration, second: native.migrationAgain },
    sessions,
}
writeFileSync(out, JSON.stringify(summary, null, 1) + "\n", { flag: "wx" })
console.log(JSON.stringify(summary.totals, null, 1))
console.log(JSON.stringify(summary.window))
