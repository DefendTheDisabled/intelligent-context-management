import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { describe, it } from "node:test"
import {
    GEMMA_4_E4B_IT_COMPACT_ARTIFACT,
    GEMMA_4_E4B_IT_COMPACT_DESCRIPTOR,
    loadGemma4E4bItCompactCounter,
    loadGemma4E4bItCompactCounterSync,
} from "../lib/accounting/gemma-4-e4b-it-compact.js"
import { loadClaudeUtokV5OpusCounterSync } from "../lib/accounting/claude-utok-all-family.js"
import {
    expectedRuntimeManifest,
    QUALIFIED_INVENTORY,
    qualifiedVocabularyAsset,
    qualifiedVocabularyLoader,
} from "../lib/accounting/qualified-inventory.js"
import {
    resetVocabularyEngineCachesForTests,
    vocabularyEngineTelemetry,
} from "../lib/accounting/vocabulary-engine.js"

/**
 * CP-ctx-058 Phase B, B-L1 — the compact WASM core, through the REAL product path.
 *
 * WHAT THIS TEST IS FOR, and what it deliberately leaves to the measurement harness. Conformance
 * across runtimes, artifact cost and merge-order controls live in
 * `testing/model-tokenizers/cp-ctx-058/measure-compact-core.mjs`, whose committed results cover
 * Node 24, Bun/win32 and Bun/linux with a byte-identical corpus signature. THIS file proves a
 * different and non-substitutable claim: that the same counts come out of the SHIPPED FACADE — the
 * inventory entry, the closure identity, the digest gates, the rule binding, the engine sharing and
 * the registered descriptor — rather than out of a harness that drives the engine directly.
 *
 * The distinction matters because every defect this landing could plausibly have shipped lives in
 * that wiring, not in the BPE loop: a table bound under the wrong identity, an engine shared where
 * it must not be, a digest gate that verifies the wrong bytes.
 */

const FIXTURES = path.join(import.meta.dirname, "fixtures", "cp058-phase-b")
const ASSET_DIR = path.join(import.meta.dirname, "..", "lib", "accounting", "assets")

const sha = (b: Uint8Array | string) =>
    createHash("sha256")
        .update(typeof b === "string" ? Buffer.from(b, "utf8") : b)
        .digest("hex")

/**
 * `String.prototype.toWellFormed` is ES2024 and this package's `lib` target predates it, so the one
 * cast lives here rather than at four call sites.
 *
 * This is not a convenience: the oracle's per-row `wellFormedUtf8Sha256` is computed over exactly
 * `toWellFormed(text)`, so lone surrogates in the corpus are replaced by U+FFFD before hashing AND
 * before counting. Using the raw text instead would change both, and the premise test below would
 * be comparing a digest of one string against a count of another.
 */
const wellFormed = (s: string): string => (s as string & { toWellFormed(): string }).toWellFormed()

interface CorpusCase {
    readonly id: string
    readonly category: string
    readonly text: string
    readonly wellFormedUtf8Sha256: string
}
interface Expectation {
    readonly id: string
    readonly count: number
}

const corpus = JSON.parse(readFileSync(path.join(FIXTURES, "corpus.json"), "utf8")) as {
    cases: CorpusCase[]
}
const expectations = JSON.parse(
    readFileSync(path.join(FIXTURES, "gemma4E4bItLiteral.json"), "utf8"),
) as { population: number; expected: Expectation[] }
const byId = new Map(corpus.cases.map((c) => [c.id, c]))

describe("CP-ctx-058 B-L1 — Gemma-4 through the compact core facade", () => {
    it("PREMISE: the oracle is the population and the text it declares", () => {
        // Asserted BEFORE any consumer assertion. A truncated or re-generated fixture must fail as
        // a FIXTURE here, never read downstream as a conformance pass over fewer rows.
        assert.equal(expectations.expected.length, expectations.population)
        assert.equal(expectations.population, 217)
        let checked = 0
        for (const row of expectations.expected) {
            const c = byId.get(row.id)
            assert.ok(c, `corpus row missing: ${row.id}`)
            assert.equal(sha(wellFormed(c.text)), c.wellFormedUtf8Sha256, `row ${row.id} text digest`)
            checked += 1
        }
        assert.equal(checked, 217)
    })

    it("counts all 217 oracle rows exactly, through the registered facade", () => {
        const counter = loadGemma4E4bItCompactCounterSync()
        // The counter IS its descriptor triple - `OrdinaryBodyCounter extends
        // OrdinaryBodyCounterDescriptor` - so identity is asserted on the counter itself.
        assert.deepEqual(
            {
                profileId: counter.profileId,
                algorithmRevision: counter.algorithmRevision,
                assetId: counter.assetId,
            },
            {
                profileId: GEMMA_4_E4B_IT_COMPACT_DESCRIPTOR.profileId,
                algorithmRevision: GEMMA_4_E4B_IT_COMPACT_DESCRIPTOR.algorithmRevision,
                assetId: GEMMA_4_E4B_IT_COMPACT_DESCRIPTOR.assetId,
            },
        )
        const failures: { id: string; expected: number; got: number }[] = []
        for (const row of expectations.expected) {
            const got = counter.count(wellFormed(byId.get(row.id)!.text))
            if (got !== row.count) failures.push({ id: row.id, expected: row.count, got })
        }
        assert.deepEqual(failures, [], `mismatched rows: ${JSON.stringify(failures.slice(0, 5))}`)
    })

    it("the async Gemma facade returns the same counts as the sync one", async () => {
        const [a, b] = [loadGemma4E4bItCompactCounterSync(), await loadGemma4E4bItCompactCounter()]
        for (const row of expectations.expected.slice(0, 40)) {
            const text = wellFormed(byId.get(row.id)!.text)
            assert.equal(a.count(text), b.count(text))
            assert.equal(a.count(text), row.count)
        }
    })

    it("DISCRIMINATES: a one-byte change to the packed table is refused, not counted", () => {
        // The confusable negative for the test above. It must fail, and it must fail at the digest
        // gate rather than by producing a plausible number - the difference between a wrong count
        // and a reported refusal. Note what this control can and cannot reach: the table's bytes are
        // pinned in the inventory, so a PERTURBED-BUT-VALID table cannot be driven through this
        // path at all by construction. Merge-order discrimination therefore belongs to the
        // measurement harness, which drives the engine directly; here the claim under test is that
        // the gate refuses.
        const dir = mkdtempSync(path.join(tmpdir(), "icm-bl1-corrupt-"))
        mkdirSync(path.join(dir, "gemma-4-e4b-it"), { recursive: true })
        copyFileSync(path.join(ASSET_DIR, "bpec_wasm.wasm"), path.join(dir, "bpec_wasm.wasm"))
        copyFileSync(path.join(ASSET_DIR, "bpec-wasm.json"), path.join(dir, "bpec-wasm.json"))
        copyFileSync(
            path.join(ASSET_DIR, "gemma-4-e4b-it", "selected-profile.json"),
            path.join(dir, "gemma-4-e4b-it", "selected-profile.json"),
        )
        const table = readFileSync(path.join(ASSET_DIR, GEMMA_4_E4B_IT_COMPACT_ARTIFACT.file))
        const corrupted = Buffer.from(table)
        corrupted[corrupted.length - 1] ^= 0x01
        writeFileSync(path.join(dir, GEMMA_4_E4B_IT_COMPACT_ARTIFACT.file), corrupted)

        assert.equal(corrupted.length, table.length, "PREMISE: the control changes bytes, not length")
        assert.throws(
            () =>
                loadGemma4E4bItCompactCounterSync({
                    assetDirectory: pathToFileURL(`${dir}${path.sep}`),
                }),
            /integrity mismatch/,
        )

        // POSITIVE CONTROL through the identical path: the SAME temp directory with the real table
        // loads and counts. Without this, the refusal above could be an artefact of using a copied
        // asset directory at all rather than of the corruption.
        writeFileSync(path.join(dir, GEMMA_4_E4B_IT_COMPACT_ARTIFACT.file), table)
        const counter = loadGemma4E4bItCompactCounterSync({
            assetDirectory: pathToFileURL(`${dir}${path.sep}`),
        })
        const row = expectations.expected[0]!
        assert.equal(counter.count(wellFormed(byId.get(row.id)!.text)), row.count)
    })

    it("DISCRIMINATES: a one-byte change to the ENGINE is refused BEFORE it is compiled", () => {
        // ADDED BY B-L1b, FROM A MEASURED GAP RATHER THAN FROM A HUNCH. The mutation campaign ran
        // the restoring mutation for each gate in the loader's trust order and recorded how many
        // pre-existing leaves each one killed. Removing the TABLE digest gate killed the leaf above;
        // removing the ENGINE digest gate killed NOTHING — so the gate protecting bytes that are
        // about to be COMPILED AND EXECUTED had no discriminating test, while the gate protecting
        // bytes that are merely read did. That asymmetry is backwards, and this closes it.
        //
        // The assertion is deliberately keyed on "engine" rather than on "integrity mismatch"
        // alone: the table gate emits the same sentence with a different label, so a loose pattern
        // would be satisfied by the wrong gate firing and this leaf would pass while the engine went
        // unchecked. The label is what makes the two rows independent.
        const dir = mkdtempSync(path.join(tmpdir(), "icm-bl1-engine-"))
        mkdirSync(path.join(dir, "gemma-4-e4b-it"), { recursive: true })
        const engine = readFileSync(path.join(ASSET_DIR, "bpec_wasm.wasm"))
        copyFileSync(path.join(ASSET_DIR, "bpec-wasm.json"), path.join(dir, "bpec-wasm.json"))
        copyFileSync(
            path.join(ASSET_DIR, GEMMA_4_E4B_IT_COMPACT_ARTIFACT.file),
            path.join(dir, GEMMA_4_E4B_IT_COMPACT_ARTIFACT.file),
        )
        copyFileSync(
            path.join(ASSET_DIR, "gemma-4-e4b-it", "selected-profile.json"),
            path.join(dir, "gemma-4-e4b-it", "selected-profile.json"),
        )
        const corrupted = Buffer.from(engine)
        // The LAST byte, so the WebAssembly header still parses: the refusal must come from the
        // digest gate and not incidentally from a compiler that choked on a broken magic number.
        corrupted[corrupted.length - 1] ^= 0x01
        writeFileSync(path.join(dir, "bpec_wasm.wasm"), corrupted)
        assert.equal(corrupted.length, engine.length, "PREMISE: the control changes bytes, not length")

        assert.throws(
            () =>
                loadGemma4E4bItCompactCounterSync({
                    assetDirectory: pathToFileURL(`${dir}${path.sep}`),
                }),
            /Vocabulary engine integrity mismatch/,
        )

        // POSITIVE CONTROL through the identical path, so the refusal is attributable to the
        // corruption rather than to loading from a copied directory.
        writeFileSync(path.join(dir, "bpec_wasm.wasm"), engine)
        const counter = loadGemma4E4bItCompactCounterSync({
            assetDirectory: pathToFileURL(`${dir}${path.sep}`),
        })
        const row = expectations.expected[0]!
        assert.equal(counter.count(wellFormed(byId.get(row.id)!.text)), row.count)
    })

    it("FAILURE IS DEPENDENCY-LOCAL: a broken table cannot disable Claude", () => {
        const dir = mkdtempSync(path.join(tmpdir(), "icm-bl1-local-"))
        mkdirSync(path.join(dir, "gemma-4-e4b-it"), { recursive: true })
        copyFileSync(path.join(ASSET_DIR, "bpec_wasm.wasm"), path.join(dir, "bpec_wasm.wasm"))
        copyFileSync(path.join(ASSET_DIR, "bpec-wasm.json"), path.join(dir, "bpec-wasm.json"))
        copyFileSync(
            path.join(ASSET_DIR, "gemma-4-e4b-it", "selected-profile.json"),
            path.join(dir, "gemma-4-e4b-it", "selected-profile.json"),
        )
        writeFileSync(path.join(dir, GEMMA_4_E4B_IT_COMPACT_ARTIFACT.file), Buffer.alloc(64))
        assert.throws(() =>
            loadGemma4E4bItCompactCounterSync({ assetDirectory: pathToFileURL(`${dir}${path.sep}`) }),
        )
        // The other engine kind is untouched and still counts.
        const claude = loadClaudeUtokV5OpusCounterSync()
        assert.ok(claude.count("the quick brown fox") > 0)
    })

    it("shares ONE compiled module per engine while binding ONE instance per vocabulary", () => {
        // The observable behind the sharing claim. A mutation that compiles per vocabulary moves
        // `modules`; one that reuses an instance across vocabularies moves `instances` the wrong way.
        resetVocabularyEngineCachesForTests()
        assert.deepEqual(
            {
                m: vocabularyEngineTelemetry().modules,
                i: vocabularyEngineTelemetry().instances,
            },
            { m: 0, i: 0 },
            "PREMISE: the reset actually cleared the caches",
        )
        loadGemma4E4bItCompactCounterSync()
        const first = vocabularyEngineTelemetry()
        assert.equal(first.modules, 1)
        assert.equal(first.instances, 1)
        loadGemma4E4bItCompactCounterSync()
        const second = vocabularyEngineTelemetry()
        assert.equal(second.modules, 1, "a second load must not recompile the engine")
        assert.equal(second.instances, 1, "a second load must not rebind the vocabulary")
        assert.equal(second.cachedModules, 1)
        assert.equal(second.cachedVocabularies, 1)
    })

    it("binds the vocabulary to a shipped wasm engine, and mints identity from the closure", () => {
        const asset = qualifiedVocabularyAsset(GEMMA_4_E4B_IT_COMPACT_DESCRIPTOR.assetId)
        const loader = qualifiedVocabularyLoader(asset.assetId)
        // The widened loader edge, asserted as a product fact rather than a schema detail: this
        // vocabulary executes through a SHIPPED ENGINE, not an npm package.
        assert.equal(loader.kind, "wasm")
        assert.equal(asset.loaderAssetId, loader.assetId)
        assert.equal(asset.ruleId, "hf-bpe-spm-r1")
        assert.equal(asset.assetId, `vocabulary-sha256:${asset.closureSha256}`)
        // The engine carries no profile of its own; it is live because a vocabulary counts through it.
        const engineProfiles = QUALIFIED_INVENTORY.profiles.filter((p) => p.assetId === loader.assetId)
        assert.deepEqual(engineProfiles, [])
    })

    it("derives a runtime manifest for the profile-less engine — the widening's THIRD surface", () => {
        // ADDED BY B-L1b, ALSO FROM A MEASURED ZERO. B-L1 widened the loader edge at five surfaces
        // and this is the one no test reached: `expectedRuntimeManifest`'s guard, which refused any
        // asset carrying no direct profile until B-L1 taught it that a live vocabulary's loader is
        // legal too. Re-narrowing it killed NOTHING, which corroborates the landing's own account
        // ("a latent divergence rather than a live defect") and is exactly why it needed a pin: a
        // rule stated three ways, with only two of the three guarded, drifts at the third.
        //
        // THE PREMISE IS THE ANTI-DEGENERACY GUARD. This leaf only exercises the loader-only arm
        // while the engine genuinely carries no profile of its own. If a future landing gives it
        // one, the first assertion fails as a PREMISE rather than passing vacuously through the
        // other arm and reporting coverage it no longer has.
        const asset = qualifiedVocabularyAsset(GEMMA_4_E4B_IT_COMPACT_DESCRIPTOR.assetId)
        const engineId = asset.loaderAssetId
        assert.equal(
            QUALIFIED_INVENTORY.profiles.filter((p) => p.assetId === engineId).length,
            0,
            "PREMISE: the engine carries no direct profile, so the loader-only arm is what runs",
        )
        assert.ok(
            QUALIFIED_INVENTORY.assets.some(
                (a) => a.kind === "vocabulary" && a.loaderAssetId === engineId,
            ),
            "PREMISE: a live vocabulary counts through it, which is the sole ground for admission",
        )
        const manifest = expectedRuntimeManifest(engineId) as {
            asset?: { assetId?: string; kind?: string }
            profiles?: unknown[]
        }
        assert.equal(manifest.asset?.assetId, engineId)
        assert.equal(manifest.asset?.kind, "wasm")
        assert.deepEqual(manifest.profiles, [], "an engine counted through indirectly lists no profile")
    })
})
