/**
 * CP-ctx-058 L8a items 4+5 — the three-runtime matrix and the cost table, in ONE campaign.
 *
 * WHY .mjs AND WHY dist/. The suites are `node:test` TypeScript and do not run under Bun unchanged.
 * This is plain JavaScript importing the BUILT `dist/` facades, so Node and both Bun runtimes
 * execute BYTE-IDENTICAL code with no loader in the way — and because `dist/` is what `npm pack`
 * ships, conformance here IS the packed build's asset verification rather than a source-tree claim.
 *
 * WHAT IT REFUSES TO PAPER OVER. A runtime that cannot load a backend, or that loads it and counts
 * differently from Node, is a FINDING: it is recorded per row and the script still exits 0 so the
 * matrix is written. Only a broken FIXTURE (bad digest, wrong population) aborts — that is an
 * instrument fault, not a result.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { createHash } from "node:crypto"
import { fileURLToPath, pathToFileURL } from "node:url"
import { dirname, join } from "node:path"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, "..", "..", "..")
const FIX = join(ROOT, "tests", "fixtures", "cp058-phase-b")

/**
 * ⚠ `file://` URL, NOT a path string. A bare absolute Windows path reaches Node's ESM loader as
 * protocol `c:` and every import fails identically — which is what the first run of this script
 * produced. It read as "all four backends unavailable on Node", i.e. exactly the shape of a real
 * finding. What distinguished it was that the REGISTRY failed the same way too: a genuine backend
 * fault cannot take out the registry import as well.
 */
const distUrl = (file) => pathToFileURL(join(ROOT, "dist", "lib", "accounting", file)).href

const sha256 = (s) => createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex")
const toWellFormed = (s) => (typeof s.toWellFormed === "function" ? s.toWellFormed() : s)
const readFix = (n) => JSON.parse(readFileSync(join(FIX, n), "utf8"))
const rss = () => process.memoryUsage().rss / (1024 * 1024)

const CORPUS = readFix("corpus.json")
const ROWS = new Map(CORPUS.cases.map((r) => [r.id, r]))

// ---- FIXTURE PREMISES. These abort: a bad fixture is not a result about a runtime. ----------
if (CORPUS.schemaVersion !== "cp-ctx-058:phase-b-corpus-v1") throw new Error("corpus schema")
if (CORPUS.caseCount !== 1553 || CORPUS.cases.length !== 1553) throw new Error("corpus population")
for (const row of CORPUS.cases) {
    if (sha256(toWellFormed(row.text)) !== row.wellFormedUtf8Sha256) {
        throw new Error(`row ${row.id} is not the text B1 counted`)
    }
}
// The digest premise must be able to FAIL, or the loop above is a formality.
{
    const probe = ROWS.get("ascii-01")
    if (!probe || sha256(toWellFormed(probe.text + "x")) === probe.wellFormedUtf8Sha256) {
        throw new Error("digest premise is not discriminating")
    }
}

const PROFILES = [
    { profileId: "kimiK3Literal", module: "kimi-k3-body-counter.js", load: "loadKimiK3BodyCounter", population: 210 },
    { profileId: "glm53Literal", module: "hf-json-body-counter.js", load: "loadGlm53BodyCounter", population: 229 },
    { profileId: "deepseekV4ProLiteral", module: "hf-json-body-counter.js", load: "loadDeepseekV4ProBodyCounter", population: 1476 },
    { profileId: "gemma4E4bItLiteral", module: "hf-json-body-counter.js", load: "loadGemma4E4bItBodyCounter", population: 217 },
]

// B1 measured latency on a 256-KiB body. Built here from the committed corpus so every runtime
// prices the SAME bytes; this is NOT B1's original fixture file, and the digest is recorded so the
// three runtimes can be compared to each other exactly.
function latencyBody() {
    const parts = []
    let bytes = 0
    for (let i = 0; bytes < 262_144; i++) {
        const row = CORPUS.cases[i % CORPUS.cases.length]
        const t = toWellFormed(row.text)
        if (!t) continue
        parts.push(t)
        bytes += Buffer.byteLength(t, "utf8")
    }
    return parts.join("\n").slice(0, 262_144)
}
const BODY = latencyBody()

const runtime = {
    name: typeof Bun !== "undefined" ? "bun" : "node",
    version: typeof Bun !== "undefined" ? Bun.version : process.versions.node,
    platform: process.platform,
    arch: process.arch,
}

const results = []
const counters = []
const baselineRss = rss()

for (const p of PROFILES) {
    const row = { profileId: p.profileId, population: p.population }
    try {
        const expectation = readFix(`${p.profileId}.json`)
        if (expectation.population !== p.population || expectation.expected.length !== p.population) {
            throw new Error("expectation population mismatch")
        }

        const mod = await import(distUrl(p.module))
        const t0 = performance.now()
        const counter = await mod[p.load]()
        row.coldInitMs = +(performance.now() - t0).toFixed(1)
        row.rssAfterPrepareMiB = +rss().toFixed(1)
        counters.push(counter)

        row.counterIdentity = { profileId: counter.profileId, algorithmRevision: counter.algorithmRevision, assetId: counter.assetId }
        if (counter.profileId !== p.profileId) throw new Error(`facade returned ${counter.profileId}`)

        // ---- T3 conformance: EVERY row of this profile's population -------------------------
        const mismatches = []
        for (const e of expectation.expected) {
            const fixture = ROWS.get(e.id)
            if (!fixture) throw new Error(`corpus missing row ${e.id}`)
            const actual = counter.count(fixture.text)
            if (actual !== e.count) mismatches.push({ id: e.id, category: fixture.category, expected: e.count, actual })
        }
        row.conformance = {
            asserted: expectation.expected.length,
            mismatches: mismatches.length,
            status: mismatches.length === 0 ? "exact" : "DIVERGED",
            sample: mismatches.slice(0, 8),
        }

        // ---- latency on the shared 256-KiB body ---------------------------------------------
        const f0 = performance.now()
        const firstCount = counter.count(BODY)
        row.firstCountMs = +(performance.now() - f0).toFixed(1)
        const w0 = performance.now()
        const warmCount = counter.count(BODY)
        row.warmCountMs = +(performance.now() - w0).toFixed(1)
        row.bodyTokens = firstCount
        if (firstCount !== warmCount) row.warmDivergence = { firstCount, warmCount }

        row.status = mismatches.length === 0 ? "ok" : "counts-differ"
    } catch (cause) {
        // A runtime that cannot run a backend is a FINDING, recorded and carried.
        row.status = "unavailable"
        row.failure = String(cause && cause.message ? cause.message : cause)
    }
    results.push(row)
}

// ---- cumulative residency, all four held at once --------------------------------------------
const cumulativeRssMiB = +rss().toFixed(1)

// ---- the registry clause: prepared once per dependency, no synchronous fallback ---------------
let registryCheck
try {
    const reg = await import(distUrl("registry.js"))
    const legacy = await import(distUrl("legacy-body-counter.js"))
    const registry = await reg.createOrdinaryCounterRegistry({
        legacyCounter: legacy.LEGACY_BODY_COUNTER,
        logger: { warn: () => {} },
        profiles: reg.DEFAULT_PROFILE_REGISTRATIONS,
    })
    await registry.prepareFor({ providerId: "opencode", modelId: "kimi-k3", apiModelId: "kimi-k3" })
    const fallbacks = registry.synchronousFallbacks()
    registryCheck = {
        prepared: "opencode/kimi-k3",
        resolvedProfileId: registry.resolvePreferred({ providerId: "opencode", modelId: "kimi-k3", apiModelId: "kimi-k3" }).profileId,
        synchronousFallbacks: fallbacks,
        status: fallbacks.length === 0 ? "ok" : "SYNCHRONOUS-FALLBACK-TAKEN",
    }
} catch (cause) {
    registryCheck = { status: "unavailable", failure: String(cause && cause.message ? cause.message : cause) }
}

const report = {
    schemaVersion: "cp-ctx-058:phase-b-runtime-matrix-v1",
    generated: new Date().toISOString(),
    runtime,
    provenance: {
        corpusSha256: sha256(readFileSync(join(FIX, "corpus.json"), "utf8")),
        corpusCases: CORPUS.caseCount,
        b1Relay: CORPUS.source.b1Relay,
        latencyBodyBytes: Buffer.byteLength(BODY, "utf8"),
        latencyBodySha256: sha256(BODY),
        note: "counts run through dist/ facades (the packed build), not the source tree",
    },
    baselineRssMiB: +baselineRss.toFixed(1),
    cumulativeRssMiB,
    profiles: results,
    registryCheck,
}

const label = process.argv[2] || `${runtime.name}-${runtime.platform}`
const outDir = join(HERE, "results")
mkdirSync(outDir, { recursive: true })
writeFileSync(join(outDir, `runtime-${label}.json`), JSON.stringify(report, null, 2) + "\n")

console.log(`\n=== ${runtime.name} ${runtime.version} (${runtime.platform}/${runtime.arch}) ===`)
for (const r of results) {
    if (r.status === "unavailable") {
        console.log(`  ${r.profileId.padEnd(22)} UNAVAILABLE — ${r.failure}`)
        continue
    }
    console.log(
        `  ${r.profileId.padEnd(22)} conf=${r.conformance.mismatches}/${r.conformance.asserted} ${r.conformance.status}` +
            `  init=${r.coldInitMs}ms first=${r.firstCountMs}ms warm=${r.warmCountMs}ms rss=${r.rssAfterPrepareMiB}MiB tok=${r.bodyTokens}`,
    )
}
console.log(`  cumulative RSS (all four resident): ${cumulativeRssMiB} MiB (baseline ${report.baselineRssMiB})`)
console.log(`  registry: ${registryCheck.status} ${registryCheck.resolvedProfileId ?? registryCheck.failure ?? ""}`)
console.log(`  written: results/runtime-${label}.json`)
