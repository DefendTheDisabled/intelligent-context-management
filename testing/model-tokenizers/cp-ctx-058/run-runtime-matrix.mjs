/**
 * CP-ctx-058 L8a items 4+5 — the runtime matrix and the cost table, in ONE campaign.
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
 *
 * ⚠ SCOPE WIDENED AT L8a-6, AND THE REASON IS NOT SYMMETRY. Bun is ICM's PRODUCTION runtime —
 * OpenCode is launched as `bun run --conditions=browser ./src/index.ts` — so every backend the
 * registry can select executes there in the field, not only the four Phase-B ones this file first
 * measured. Section 2 therefore adds o200k (whose loader root comes from `createRequire`, a
 * DIFFERENT mechanism from Phase-B's `import.meta.resolve`, and one no run had ever exercised under
 * Bun) and all three Claude WASM facades, including the retained `v5-only` artifact.
 *
 * ⚠ SECTION 1 AND THE CORPUS SIGNATURE WERE REMOVED AT L9-U, AND WHAT THAT COSTS IS STATED HERE
 * RATHER THAN LEFT TO BE NOTICED. The 2026-09-18 ruling withdrew the four vendored vocabularies, so
 * the four Phase-B profile rows have nothing to measure. Their shared oracle corpus moved to the
 * project repo's evidence home to serve as the compact WASM core's acceptance oracle, which takes
 * two things with it:
 *   - the CROSS-RUNTIME SIGNATURE (every one of 1,553 corpus rows counted in order, reduced to one
 *     digest). That was the evidence that two runtimes agree over 1.7 MB of mixed text rather than
 *     over 57 short samples. It is NOT re-pointed at the evidence home — this script lives in the
 *     ICM repo and must not depend on a path outside it — and NOT rebuilt on substitute bytes,
 *     because reusing the field names over different text would make new runs silently
 *     non-comparable with the three committed result files.
 *   - the 256-KiB LATENCY BODY, built from those same corpus rows so every runtime priced identical
 *     bytes. Removed for the same reason, and the latency columns with it.
 * What remains is evidence kind (a): the SAME committed expectations the suites assert — the 57
 * o200k reference plans and the literal-marker policy, the retained Opus body vectors, the
 * per-family trailing-newline ladder, and the 63 recorded Sonnet `message_count` rows with their
 * 45/63 Opus confusable. Those are compared row by row on every runtime, so cross-runtime agreement
 * is still measured; it is measured over a smaller, fully committed population.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { dirname, join, sep } from "node:path"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, "..", "..", "..")

/**
 * ⚠ `file://` URL, NOT a path string. A bare absolute Windows path reaches Node's ESM loader as
 * protocol `c:` and every import fails identically — which is what the first run of this script
 * produced. It read as "all four backends unavailable on Node", i.e. exactly the shape of a real
 * finding. What distinguished it was that the REGISTRY failed the same way too: a genuine backend
 * fault cannot take out the registry import as well.
 */
const distUrl = (file) => pathToFileURL(join(ROOT, "dist", "lib", "accounting", file)).href

const rss = () => process.memoryUsage().rss / (1024 * 1024)

const runtime = {
    name: typeof Bun !== "undefined" ? "bun" : "node",
    version: typeof Bun !== "undefined" ? Bun.version : process.versions.node,
    platform: process.platform,
    arch: process.arch,
}

// Counters are RETAINED, not merely constructed: the cumulative RSS figure below is only about
// what is still resident, and a counter the collector has already reclaimed would understate it.
const counters = []

// =============================================================================================
// SECTION 2 — the registry's backends: o200k and the three Claude WASM facades.
//
// Section 1 (the four Phase-B vocabulary profiles) was removed at L9-U with the vocabularies it
// measured; see the file docblock for what its corpus carried and why it is not substituted.
// =============================================================================================

/**
 * ⚠ THE TREE THIS SECTION IS ABOUT, asserted before anything is concluded from it.
 *
 * §7.64 instrument failure 5: a probe sited in %TEMP% reported Bun successes that came from Bun's
 * GLOBAL INSTALL CACHE, which holds gpt-tokenizer@4.0.0 where ICM pins 3.4.0. The resolution
 * landing inside this worktree is what makes every o200k number below a statement about the
 * installed, pinned tree. A failure here is an INSTRUMENT fault and aborts; it is not a finding
 * about a runtime.
 */
const NORMAL = (p) => p.replace(/\\/g, "/")
const requireHere = createRequire(import.meta.url)
const GPT_ROOT = dirname(requireHere.resolve("gpt-tokenizer/package.json"))
if (!NORMAL(GPT_ROOT).startsWith(NORMAL(ROOT))) {
    throw new Error(`gpt-tokenizer resolved OUTSIDE the worktree (${GPT_ROOT}) — wrong tree`)
}
const GPT_VERSION = JSON.parse(readFileSync(join(GPT_ROOT, "package.json"), "utf8")).version

// The 57 reference plans that ship inside the pinned dependency — the same corpus
// `cp058-o200k-reference-plans.test.ts` makes its `evidenceRef`, with the same two premises.
const PLANS_PATH = join(GPT_ROOT, "data", "TestPlans.txt")
const PLANS_BYTES = readFileSync(PLANS_PATH)
if (
    PLANS_BYTES.byteLength !== 84_520 ||
    createHash("sha256").update(PLANS_BYTES).digest("hex") !==
        "d0a7902a3b2ef9ad950044663c21426323a2c860df72c9c0e73c0c03a68e7169"
) {
    throw new Error("o200k reference-plan corpus is not the bytes these expectations came from")
}
const PLANS_TEXT = PLANS_BYTES.toString("utf8")
const PLANS = []
for (const block of PLANS_TEXT.split("\n\n")) {
    const [nameLine, sampleLine, encodedLine] = block.split("\n")
    if (!nameLine || !sampleLine || !encodedLine) continue
    if (nameLine.split(": ")[1] !== "o200k_base") continue
    PLANS.push({
        sample: sampleLine.split(": ").slice(1).join(": "),
        encoded: JSON.parse(encodedLine.split(": ")[1] ?? "[]"),
    })
}
if (PLANS.length !== 57) throw new Error(`parsed ${PLANS.length} o200k plans, expected 57`)
// The parser's own positive control: a selector that matched nothing would satisfy every "every
// plan…" comparison below by vacuity, and would look exactly like a clean run.
{
    const none = PLANS_TEXT.split("\n\n")
        .map((b) => b.split("\n")[0])
        .filter((l) => l === "EncodingName: no_such_encoding")
    if (none.length !== 0) throw new Error("plan parser control is degenerate")
}

/**
 * The eight special-token strings, taken FROM THE LIBRARY rather than hand-copied — a second
 * hand-written copy of a vocabulary's markers is a second thing that can drift.
 *
 * Resolved ATTACHED (`import.meta.resolve(...)`, never lifted into a variable): that is the exact
 * distinction F-BUN-1 turned on, and an instrument that made the mistake the product just stopped
 * making would fail on Bun for the wrong reason.
 */
const O200K_HREF = import.meta.resolve("gpt-tokenizer/encoding/o200k_base")
if (!NORMAL(fileURLToPath(O200K_HREF)).startsWith(NORMAL(ROOT))) {
    throw new Error(`o200k encoding resolved OUTSIDE the worktree (${O200K_HREF})`)
}
const o200kModule = await import(O200K_HREF)
const MARKERS = [
    o200kModule.EndOfText,
    o200kModule.FimPrefix,
    o200kModule.FimMiddle,
    o200kModule.FimSuffix,
    o200kModule.ImStart,
    o200kModule.ImEnd,
    o200kModule.ImSep,
    o200kModule.EndOfPrompt,
]
if (MARKERS.length !== 8 || MARKERS.some((m) => typeof m !== "string" || m.length === 0)) {
    throw new Error("special-token markers did not load from the library")
}
/** The five exact pins the suite carries, so a rule change is caught by VALUE and not only by shape. */
const MARKER_PINS = [
    [o200kModule.EndOfText, 7],
    [o200kModule.ImStart, 6],
    [o200kModule.ImEnd, 6],
    [o200kModule.EndOfPrompt, 7],
    [o200kModule.FimPrefix, 6],
]

// The packed asset tree, for the raw-ABI checks. The facades default to this same directory, and
// the artifact digests asserted below are what proves the two are the same bytes.
const ASSET_DIR = pathToFileURL(join(ROOT, "dist", "lib", "accounting", "assets") + sep)

const SONNET_PATH = join(ROOT, "tests", "fixtures", "cp058-sonnet5-live.json")
const SONNET_BYTES = readFileSync(SONNET_PATH)
if (
    SONNET_BYTES.byteLength !== 5_203 ||
    createHash("sha256").update(SONNET_BYTES).digest("hex") !==
        "6ea5dfc68cf1f13d76a732bb42cb18296ec25614fcdc400d3b30c4b7eb29b6b3"
) {
    throw new Error("the Sonnet live fixture is not the bytes these expectations came from")
}
const SONNET_ROWS = JSON.parse(SONNET_BYTES.toString("utf8"))
if (SONNET_ROWS.length !== 63) throw new Error("Sonnet fixture population is not 63")

function wasmExports(file) {
    const bytes = readFileSync(new URL(file, ASSET_DIR))
    const module = new WebAssembly.Module(bytes)
    return new WebAssembly.Instance(module, {}).exports
}
function callWasm(exports, fn, text, family) {
    const encoded = new TextEncoder().encode(text)
    const pointer = exports.alloc(encoded.length)
    new Uint8Array(exports.memory.buffer, pointer, encoded.length).set(encoded)
    try {
        return exports[fn](pointer, encoded.length, family)
    } finally {
        exports.dealloc(pointer, encoded.length)
    }
}

/** The Phase-B V5 body vectors the shipped Opus profile has always been held to (A2). */
const OPUS_VECTORS = [
    ["", 0],
    ["hello world\n", 3],
    ["test\u0897text", 5],
    ["a\u0897\u0301b", 6],
    ["a\u0301\u0897b", 5],
    ["x\u{105d2}\u0307y", 8],
    ["x\u{105c9}y", 6],
]

const BACKENDS = [
    {
        id: "o200kBaseLiteral",
        module: "o200k-body-counter.js",
        load: "loadO200kBodyCounter",
        expectations: async (counter, mod) => {
            const checks = []
            // THE RULE'S OWN PREMISE: these counts are only about o200k if the installed vocabulary
            // is the qualified one. The facade verifies it internally; asserting it here too is what
            // makes a silent swap fail as a premise instead of as 57 conformance errors.
            const dep = mod.O200K_BODY_COUNTER_DEPENDENCY
            const vocabulary = readFileSync(join(GPT_ROOT, dep.vocabularyFile))
            checks.push(["vocabulary bytes", vocabulary.byteLength, dep.vocabularyBytes])
            checks.push([
                "vocabulary sha256",
                createHash("sha256").update(vocabulary).digest("hex"),
                dep.vocabularySha256,
            ])
            checks.push(["package version", GPT_VERSION, dep.packageVersion])
            let planMismatches = 0
            for (const plan of PLANS) {
                if (counter.count(plan.sample) !== plan.encoded.length) planMismatches += 1
            }
            checks.push(["57 reference plans", planMismatches, 0])
            checks.push([
                "reference plan token total",
                PLANS.reduce((t, p) => t + counter.count(p.sample), 0),
                PLANS.reduce((t, p) => t + p.encoded.length, 0),
            ])
            // The literal-text POLICY, which is the whole reason this primitive exists: a marker is
            // body text, never one structural token.
            checks.push([
                "every marker > 1 token (literal policy)",
                MARKERS.every((m) => counter.count(m) > 1),
                true,
            ])
            for (const [marker, expected] of MARKER_PINS) {
                checks.push([`marker ${JSON.stringify(marker)}`, counter.count(marker), expected])
            }
            return checks
        },
    },
    {
        id: "claudeUtokV5Opus",
        module: "claude-utok-all-family.js",
        load: "loadClaudeUtokV5OpusCounter",
        expectations: async (counter, mod) => {
            const artifact = mod.CLAUDE_UTOK_ALL_FAMILY_ARTIFACT
            const bytes = readFileSync(new URL(artifact.file, ASSET_DIR))
            const checks = [
                ["packed artifact bytes", bytes.byteLength, artifact.bytes],
                [
                    "packed artifact sha256",
                    createHash("sha256").update(bytes).digest("hex"),
                    artifact.sha256,
                ],
                ["opus family id", artifact.opusFamily, 2],
            ]
            for (const [text, expected] of OPUS_VECTORS) {
                checks.push([`vector ${JSON.stringify(text)}`, counter.count(text), expected])
            }
            // Family 2 strips trailing raw ASCII whitespace, so 16 and 17 newlines count ALIKE.
            checks.push(["ladder 16\\n", counter.count("hello" + "\n".repeat(16)), 2])
            checks.push(["ladder 17\\n", counter.count("hello" + "\n".repeat(17)), 2])
            return checks
        },
    },
    {
        id: "claudeUtokV5Sonnet",
        module: "claude-utok-all-family.js",
        load: "loadClaudeUtokV5SonnetCounter",
        expectations: async (counter, mod) => {
            const artifact = mod.CLAUDE_UTOK_ALL_FAMILY_ARTIFACT
            const checks = [["sonnet family id", artifact.sonnetFamily, 3]]
            // The DISCRIMINATOR between the two facades: family 3's ladder distinguishes 16 from 17.
            // If both facades shared one family this contrast would collapse.
            checks.push(["ladder 16\\n", counter.count("hello" + "\n".repeat(16)), 2])
            checks.push(["ladder 17\\n", counter.count("hello" + "\n".repeat(17)), 3])
            // The 63 recorded provider rows are FULL-MESSAGE counts (body + per-family frame), so
            // they are reached through `message_count`, not the body counter — comparing them
            // against `count` would silently compare two different quantities.
            const exports = wasmExports(artifact.file)
            let sonnetExact = 0
            let opusExact = 0
            for (const row of SONNET_ROWS) {
                if (callWasm(exports, "message_count", row.text, 3) === row.count) sonnetExact += 1
                if (callWasm(exports, "message_count", row.text, 2) === row.count) opusExact += 1
            }
            checks.push(["63 live message_count rows, family 3", sonnetExact, 63])
            // CONFUSABLE NEGATIVE through the same instrument: a family selector that did nothing
            // would score 63 here too.
            checks.push(["Opus family on the same rows (must differ)", opusExact, 45])
            return checks
        },
    },
    {
        id: "selectedCtokV5Opus",
        module: "selected-ctok-v5-opus.js",
        load: "loadSelectedCtokV5OpusCounter",
        expectations: async (counter, mod) => {
            const artifact = mod.SELECTED_CTOK_V5_OPUS_ARTIFACT
            const bytes = readFileSync(new URL(artifact.file, ASSET_DIR))
            const checks = [
                ["packed artifact bytes", bytes.byteLength, artifact.bytes],
                [
                    "packed artifact sha256",
                    createHash("sha256").update(bytes).digest("hex"),
                    artifact.sha256,
                ],
                ["family id", artifact.family, 2],
                // A DIFFERENT artifact from the all-family one, which is the point of retaining it.
                [
                    "distinct from the all-family artifact",
                    artifact.sha256 !== "7b55ece284358392ddae7a20457dd1a4acc77425921a625e0d09aaa7e6a10f33",
                    true,
                ],
            ]
            // The retained artifact implements the SAME Opus rule; the all-family suite's vectors
            // are the ones it was always held to. Measured here, not assumed — a divergence is a
            // finding about the retained binary, not a reason to soften the vectors.
            for (const [text, expected] of OPUS_VECTORS) {
                checks.push([`vector ${JSON.stringify(text)}`, counter.count(text), expected])
            }
            checks.push(["ladder 16\\n", counter.count("hello" + "\n".repeat(16)), 2])
            checks.push(["ladder 17\\n", counter.count("hello" + "\n".repeat(17)), 2])
            return checks
        },
    },
]

const backendResults = []
const backendBaselineRss = rss()
for (const backend of BACKENDS) {
    const row = { id: backend.id }
    try {
        const mod = await import(distUrl(backend.module))
        const t0 = performance.now()
        const counter = await mod[backend.load]()
        row.coldInitMs = +(performance.now() - t0).toFixed(1)
        row.counterIdentity = {
            profileId: counter.profileId,
            algorithmRevision: counter.algorithmRevision,
            assetId: counter.assetId,
        }
        counters.push(counter)

        const checks = await backend.expectations(counter, mod)
        const failures = checks
            .filter(([, actual, expected]) => actual !== expected)
            .map(([name, actual, expected]) => ({ check: name, actual, expected }))
        row.expectations = {
            asserted: checks.length,
            mismatches: failures.length,
            status: failures.length === 0 ? "exact" : "DIVERGED",
            sample: failures.slice(0, 8),
        }

        row.rssAfterMiB = +rss().toFixed(1)
        row.status = failures.length === 0 ? "ok" : "counts-differ"
    } catch (cause) {
        row.status = "unavailable"
        row.failure = String(cause && cause.message ? cause.message : cause)
    }
    backendResults.push(row)
}
const backendCumulativeRssMiB = +rss().toFixed(1)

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
    // RE-AIMED AT L9-U: this prepared `opencode/kimi-k3`, which no longer resolves to anything.
    // An exact Claude route is the replacement because the clause is about ASYNC preparation
    // settling a dependency before any selection reaches it — awaiting `prepareFor` first is what
    // makes an empty `synchronousFallbacks()` meaningful. Selecting WITHOUT preparing would record
    // a `selection` fallback here, since every shipped registration carries `loadSync`.
    const route = { providerId: "anthropic", modelId: "claude-opus-5", apiModelId: "claude-opus-5" }
    await registry.prepareFor(route)
    const fallbacks = registry.synchronousFallbacks()
    registryCheck = {
        prepared: "anthropic/claude-opus-5",
        resolvedProfileId: registry.resolvePreferred(route).profileId,
        synchronousFallbacks: fallbacks,
        status: fallbacks.length === 0 ? "ok" : "SYNCHRONOUS-FALLBACK-TAKEN",
    }
} catch (cause) {
    registryCheck = { status: "unavailable", failure: String(cause && cause.message ? cause.message : cause) }
}

const report = {
    // v2: SHAPE CHANGED AT L9-U. `profiles`, `corpusSignature`, the latency columns and the corpus
    // provenance are gone with section 1, so a consumer must not read a v1 file and a v2 file as
    // the same record. The three committed v1 results stay exactly as measured.
    schemaVersion: "cp-ctx-058:runtime-matrix-v2",
    generated: new Date().toISOString(),
    runtime,
    provenance: {
        note: "counts run through dist/ facades (the packed build), not the source tree",
        o200kTree: { root: NORMAL(GPT_ROOT), version: GPT_VERSION, plans: PLANS.length },
        referencePlansSha256: createHash("sha256").update(PLANS_BYTES).digest("hex"),
        sonnetFixtureSha256: createHash("sha256").update(SONNET_BYTES).digest("hex"),
    },
    backends: backendResults,
    backendBaselineRssMiB: +backendBaselineRss.toFixed(1),
    backendCumulativeRssMiB,
    registryCheck,
}

const label = process.argv[2] || `${runtime.name}-${runtime.platform}`
const outDir = join(HERE, "results")
mkdirSync(outDir, { recursive: true })
writeFileSync(join(outDir, `runtime-${label}.json`), JSON.stringify(report, null, 2) + "\n")

console.log(`\n=== ${runtime.name} ${runtime.version} (${runtime.platform}/${runtime.arch}) ===`)
console.log(`  --- o200k + the three Claude WASM facades ---`)
for (const r of backendResults) {
    if (r.status === "unavailable") {
        console.log(`  ${r.id.padEnd(22)} UNAVAILABLE — ${r.failure}`)
        continue
    }
    console.log(
        `  ${r.id.padEnd(22)} exp=${r.expectations.mismatches}/${r.expectations.asserted} ${r.expectations.status}` +
            `  init=${r.coldInitMs}ms rss=${r.rssAfterMiB}MiB`,
    )
    for (const f of r.expectations.sample) {
        console.log(`      ✗ ${f.check}: got ${JSON.stringify(f.actual)}, expected ${JSON.stringify(f.expected)}`)
    }
}
console.log(`  cumulative RSS (everything resident): ${backendCumulativeRssMiB} MiB`)
console.log(`  registry: ${registryCheck.status} ${registryCheck.resolvedProfileId ?? registryCheck.failure ?? ""}`)
console.log(`  written: results/runtime-${label}.json`)
