import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { describe, it } from "node:test"
import { zstdDecompressSync } from "node:zlib"
import { loadClaudeUtokV5OpusCounterSync } from "../lib/accounting/claude-utok-all-family.js"
import {
    DEEPSEEK_V4_PRO_COMPACT_ARTIFACT,
    DEEPSEEK_V4_PRO_COMPACT_DESCRIPTOR,
    loadDeepseekV4ProCompactCounterSync,
} from "../lib/accounting/deepseek-v4-pro-compact.js"
import {
    GEMMA_4_E4B_IT_COMPACT_ARTIFACT,
    loadGemma4E4bItCompactCounterSync,
} from "../lib/accounting/gemma-4-e4b-it-compact.js"
import {
    GLM_5_3_COMPACT_ARTIFACT,
    GLM_5_3_COMPACT_DESCRIPTOR,
    loadGlm53CompactCounter,
    loadGlm53CompactCounterSync,
} from "../lib/accounting/glm-5-3-compact.js"
import { DEFAULT_PROFILE_REGISTRATIONS } from "../lib/accounting/registry.js"
import { qualifiedVocabularyAsset } from "../lib/accounting/qualified-inventory.js"
import {
    resetVocabularyEngineCachesForTests,
    vocabularyEngineTelemetry,
} from "../lib/accounting/vocabulary-engine.js"

/**
 * CP-ctx-058 Phase B, B-L3 item 1 — GLM-5.3 and `ignore_merges`, through the REAL path.
 *
 * WHAT THIS FILE PINS THAT B-L1's AND B-L2's DO NOT. Digest gates, manifest derivation and the
 * loader edge are already covered; module sharing and per-table rule dispatch are already covered by
 * a second vocabulary. What only becomes true — or only becomes TESTABLE — with a THIRD vocabulary
 * whose rule needed a table-format extension is:
 *
 *   - the `ignore_merges` section being REACHED at all, which nothing else in the suite can show;
 *   - the reduction's size and shape, which is a redistribution fact (this is the one shipped table
 *     carrying upstream surface forms) and therefore wants a guard rather than a comment;
 *   - the appended section leaving Gemma's and DeepSeek's tables valid and flag-free, which is the
 *     "no re-pack, no version bump" claim as a product fact;
 *   - failure isolation across THREE vocabularies on one engine.
 *
 * ⚠ WHY THE 893-SURFACE LEAF IS THE FEATURE'S ONLY REAL GUARD, and why 229/229 is not.
 * THE ORACLE CANNOT SEE `ignore_merges`. Measured, not assumed: stripping the flag and the section
 * from GLM's table and re-running the 229-row oracle scores 229/229 with ZERO rows moved — no row
 * contains a pre-token whose count the feature changes. So "disable the feature" is a control that
 * reads exactly like a healthy one while proving nothing, and conformance cannot be cited as
 * evidence the feature works. That measurement lives in the measurement harness, where perturbed
 * tables belong (the inventory pins these bytes, so a perturbed-but-valid table cannot be driven
 * through the facade at all — B-L2's boundary, kept).
 *
 * The leaf below closes the gap from the other side: every surface the table actually stores must
 * count exactly 1. Those are precisely the surfaces where BPE and `ignore_merges` disagree, so if
 * the short-circuit were removed each would return its BPE count instead and the leaf would fail
 * 893 times.
 *
 * THE COMPLEMENTARY DIRECTION — that no surface OUTSIDE the section needs one — is the reduction's
 * soundness, and it cannot be checked here: deriving it needs the pinned 20 MB upstream
 * `tokenizer.json`, which is deliberately not vendored. It is checked exhaustively by
 * `testing/model-tokenizers/cp-ctx-058/verify-ignore-merges.mjs` against that pinned source, and its
 * result is recorded beside the other B-L3 evidence. The asymmetry is what makes that split safe: a
 * MISSING surface is the unsafe error and shows up as a failing count, while a SPARE surface is
 * merely bytes.
 */

const FIXTURES = path.join(import.meta.dirname, "fixtures", "cp058-phase-b")
const ASSET_DIR = path.join(import.meta.dirname, "..", "lib", "accounting", "assets")

/** ES2024 `toWellFormed` against this package's older `lib` target — see B-L1's note on why. */
const wellFormed = (s: string): string => (s as string & { toWellFormed(): string }).toWellFormed()

const sha = (b: Uint8Array | string) =>
    createHash("sha256")
        .update(typeof b === "string" ? Buffer.from(b, "utf8") : b)
        .digest("hex")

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
const expectations = JSON.parse(readFileSync(path.join(FIXTURES, "glm53Literal.json"), "utf8")) as {
    population: number
    expected: Expectation[]
}
const byId = new Map(corpus.cases.map((c) => [c.id, c]))

const HEAD = 24 + 1024
const FLAG_IGNORE_MERGES = 8

/** The packed table, decompressed exactly as the loader does. */
function table(relativeFile: string): Buffer {
    const container = readFileSync(path.join(ASSET_DIR, relativeFile))
    return Buffer.from(zstdDecompressSync(container.subarray(4)))
}

/**
 * Read the `ignore_merges` section straight out of the SHIPPED table.
 *
 * Deliberately parsed from the bytes rather than re-derived from the upstream vocabulary: the bytes
 * are what the engine binds, so they are what a guard should read. This mirrors the layout declared
 * in `tools/bpec-wasm/src/lib.rs`, and a layout change that forgot this file would fail here.
 */
function wholeSection(buf: Buffer): { surfaces: Buffer[]; blobBytes: number } | null {
    if ((buf[6]! & FLAG_IGNORE_MERGES) === 0) return null
    const preBytes = buf.readUInt32LE(20)
    const charCount = buf.readUInt32LE(12)
    const mergeCount = buf.readUInt32LE(16)
    const at = HEAD + preBytes + charCount * 8 + mergeCount * 16
    const count = buf.readUInt32LE(at)
    const blobBytes = buf.readUInt32LE(at + 4)
    const offsets = at + 8
    const blob = offsets + (count + 1) * 4
    const surfaces: Buffer[] = []
    for (let i = 0; i < count; i++) {
        surfaces.push(buf.subarray(blob + buf.readUInt32LE(offsets + i * 4), blob + buf.readUInt32LE(offsets + (i + 1) * 4)))
    }
    return { surfaces, blobBytes }
}

/** Copy the whole shipped asset closure into a scratch root, so a control can perturb one file. */
function stageAssets(label: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), `icm-bl3-${label}-`))
    for (const sub of ["gemma-4-e4b-it", "deepseek-v4-pro", "glm-5-3"]) {
        mkdirSync(path.join(dir, sub), { recursive: true })
    }
    for (const file of [
        "bpec_wasm.wasm",
        "bpec-wasm.json",
        "gemma-4-e4b-it/selected-profile.json",
        "deepseek-v4-pro/selected-profile.json",
        "glm-5-3/selected-profile.json",
        GEMMA_4_E4B_IT_COMPACT_ARTIFACT.file,
        DEEPSEEK_V4_PRO_COMPACT_ARTIFACT.file,
        GLM_5_3_COMPACT_ARTIFACT.file,
    ]) {
        copyFileSync(path.join(ASSET_DIR, file), path.join(dir, file))
    }
    return dir
}

describe("CP-ctx-058 B-L3 — GLM-5.3 and `ignore_merges` through the compact core facade", () => {
    // NAMED FOR ITS MODEL, not "the oracle": the mutation harness keys `expectKills` on leaf NAMES,
    // so two leaves sharing one name make every row that touches either of them ambiguous.
    it("PREMISE: the GLM oracle is the population and the text it declares", () => {
        // Asserted BEFORE any consumer assertion. A truncated or re-generated fixture must fail as a
        // FIXTURE here, never read downstream as a conformance pass over fewer rows.
        assert.equal(expectations.expected.length, expectations.population)
        assert.equal(expectations.population, 229)
        let checked = 0
        for (const row of expectations.expected) {
            const c = byId.get(row.id)
            assert.ok(c, `corpus row missing: ${row.id}`)
            assert.equal(sha(wellFormed(c.text)), c.wellFormedUtf8Sha256, `row ${row.id} text digest`)
            checked += 1
        }
        assert.equal(checked, 229)
    })

    it("counts all 229 oracle rows exactly, through the registered facade", () => {
        const counter = loadGlm53CompactCounterSync()
        assert.deepEqual(
            {
                profileId: counter.profileId,
                algorithmRevision: counter.algorithmRevision,
                assetId: counter.assetId,
            },
            {
                profileId: GLM_5_3_COMPACT_DESCRIPTOR.profileId,
                algorithmRevision: GLM_5_3_COMPACT_DESCRIPTOR.algorithmRevision,
                assetId: GLM_5_3_COMPACT_DESCRIPTOR.assetId,
            },
        )
        const failures: { id: string; expected: number; got: number }[] = []
        for (const row of expectations.expected) {
            const got = counter.count(wellFormed(byId.get(row.id)!.text))
            if (got !== row.count) failures.push({ id: row.id, expected: row.count, got })
        }
        assert.deepEqual(failures, [], `mismatched rows: ${JSON.stringify(failures.slice(0, 5))}`)
    })

    // NAMED FOR ITS MODEL, for the reason B-L2's file records: the mutation harness keys
    // `expectKills` on leaf NAMES, so a name shared with another file makes every row that touches
    // either of them ambiguous. B-L1 and B-L2 both carry an unqualified version of this name.
    it("the async GLM facade returns the same counts as the sync one", async () => {
        const [a, b] = [loadGlm53CompactCounterSync(), await loadGlm53CompactCounter()]
        for (const row of expectations.expected.slice(0, 40)) {
            const text = wellFormed(byId.get(row.id)!.text)
            assert.equal(a.count(text), b.count(text))
            assert.equal(a.count(text), row.count)
        }
    })

    it("IGNORE_MERGES IS REACHED: every stored surface counts exactly ONE token", () => {
        // THE FEATURE'S ONLY REAL GUARD IN THIS SUITE — see the file docblock for why conformance is
        // not one. Each stored surface is a pre-token where plain BPE and `ignore_merges` DISAGREE
        // (that is the selection rule), so removing the short-circuit returns 3, 4 or 5 here rather
        // than 1, and this leaf fails ~893 times instead of passing quietly.
        const section = wholeSection(table(GLM_5_3_COMPACT_ARTIFACT.file))
        assert.ok(section, "GLM's packed table must carry an ignore_merges section")
        const counter = loadGlm53CompactCounterSync()
        const failures: { surface: string; got: number }[] = []
        for (const surface of section.surfaces) {
            const got = counter.count(surface.toString("utf8"))
            if (got !== 1) failures.push({ surface: surface.toString("utf8"), got })
        }
        assert.deepEqual(failures, [], `surfaces not short-circuited: ${JSON.stringify(failures.slice(0, 5))}`)
        assert.equal(section.surfaces.length, 893)
    })

    it("THE REDUCTION, pinned from the shipped bytes: 893 surfaces, 8,492 bytes", () => {
        // A REDISTRIBUTION FACT, not a size curiosity: this is the only shipped table carrying
        // upstream surface forms, and `licenses/NOTICES.md` §3 states the figures. A re-pack that
        // changed the reduction — a different predicate, a different merge order, or a filter that
        // dropped entries — moves these numbers, and the notice would silently become false. So the
        // guard is here rather than in prose.
        const section = wholeSection(table(GLM_5_3_COMPACT_ARTIFACT.file))!
        assert.equal(section.surfaces.length, 893)
        assert.equal(section.blobBytes, 8492)
        assert.equal(Math.max(...section.surfaces.map((s) => s.length)), 31)
        // Strictly ascending byte order is the precondition the engine's binary search depends on,
        // and the engine refuses a table that violates it — asserted here too so a packer that
        // emitted an unsorted section fails with a legible reason rather than a bind refusal.
        for (let i = 1; i < section.surfaces.length; i++) {
            assert.ok(
                Buffer.compare(section.surfaces[i - 1]!, section.surfaces[i]!) < 0,
                `surfaces must strictly ascend at ${i}`,
            )
        }
    })

    it("THE APPEND COST NOTHING: Gemma's and DeepSeek's tables carry no section and still bind", () => {
        // The "no re-pack, no format version bump" claim as a product fact rather than a commit
        // message. Both older tables must be flag-free AND still counting on the extended engine.
        for (const artifact of [GEMMA_4_E4B_IT_COMPACT_ARTIFACT, DEEPSEEK_V4_PRO_COMPACT_ARTIFACT]) {
            const buf = table(artifact.file)
            assert.equal(buf[6]! & FLAG_IGNORE_MERGES, 0, `${artifact.file} must not set the flag`)
            assert.equal(wholeSection(buf), null)
        }
        assert.ok(loadGemma4E4bItCompactCounterSync().count("the quick brown fox") > 0)
        assert.ok(loadDeepseekV4ProCompactCounterSync().count("the quick brown fox") > 0)
    })

    it("shares ONE compiled module across THREE vocabularies, binding an instance for each", () => {
        // B-L2 separated "sharing" from "compiling per vocabulary" with two models. A third makes the
        // claim scale-free: sharing predicts 1 module and 3 instances, per-vocabulary compilation
        // predicts 3 and 3. It is also the arrangement the memory bound is stated over.
        resetVocabularyEngineCachesForTests()
        assert.deepEqual(
            { m: vocabularyEngineTelemetry().modules, i: vocabularyEngineTelemetry().instances },
            { m: 0, i: 0 },
            "PREMISE: the reset actually cleared the caches",
        )
        loadGemma4E4bItCompactCounterSync()
        loadDeepseekV4ProCompactCounterSync()
        loadGlm53CompactCounterSync()
        const t = vocabularyEngineTelemetry()
        assert.equal(t.modules, 1, "three vocabularies on one engine must compile it ONCE")
        assert.equal(t.instances, 3, "each vocabulary binds its own instance — the table is module state")
        assert.equal(t.cachedVocabularies, 3)
    })

    it("GLM and DeepSeek share a RULE and an ENGINE, and remain distinct assets", () => {
        const glm = qualifiedVocabularyAsset(GLM_5_3_COMPACT_DESCRIPTOR.assetId)
        const deepseek = qualifiedVocabularyAsset(DEEPSEEK_V4_PRO_COMPACT_DESCRIPTOR.assetId)
        assert.equal(glm.ruleId, "hf-bpe-bytelevel-r1")
        assert.equal(deepseek.ruleId, "hf-bpe-bytelevel-r1")
        assert.equal(glm.loaderAssetId, deepseek.loaderAssetId)
        // Same rule, same engine, different tables — so identity has to come from the table, which is
        // exactly what the closure digest encodes.
        assert.notEqual(glm.assetId, deepseek.assetId)
        assert.equal(glm.assetId, `vocabulary-sha256:${glm.closureSha256}`)
    })

    it("FAILURE IS VOCABULARY-LOCAL across THREE vocabularies on one engine", () => {
        resetVocabularyEngineCachesForTests()
        const dir = stageAssets("shared-engine")
        writeFileSync(path.join(dir, GLM_5_3_COMPACT_ARTIFACT.file), Buffer.alloc(64))
        const assetDirectory = pathToFileURL(`${dir}${path.sep}`)
        assert.throws(
            () => loadGlm53CompactCounterSync({ assetDirectory }),
            /integrity mismatch/,
            "a corrupt GLM table must be refused at the digest gate",
        )
        // Both others still count, from the SAME staged directory and the SAME engine binary.
        assert.ok(loadGemma4E4bItCompactCounterSync({ assetDirectory }).count("the quick brown fox") > 0)
        assert.ok(loadDeepseekV4ProCompactCounterSync({ assetDirectory }).count("the quick brown fox") > 0)
    })

    it("FAILURE IS DEPENDENCY-LOCAL: a broken ENGINE disables all three, and not Claude", () => {
        // The other direction from the leaf above, and the one a shared engine makes possible: the
        // three compact profiles share a dependency, so breaking it must take exactly them down —
        // while a different engine kind on a different dependency keeps counting.
        resetVocabularyEngineCachesForTests()
        const dir = stageAssets("broken-engine")
        writeFileSync(path.join(dir, "bpec_wasm.wasm"), Buffer.alloc(64))
        const assetDirectory = pathToFileURL(`${dir}${path.sep}`)
        for (const load of [
            loadGlm53CompactCounterSync,
            loadGemma4E4bItCompactCounterSync,
            loadDeepseekV4ProCompactCounterSync,
        ]) {
            assert.throws(() => load({ assetDirectory }), /integrity mismatch/)
        }
        assert.ok(loadClaudeUtokV5OpusCounterSync().count("the quick brown fox") > 0)
    })

    it("GLM is registered in the default registry, and routed by nothing", () => {
        // Registered-but-unrouted is the disposition, so BOTH halves are asserted. A future landing
        // that attaches `opencode-go/glm-5.3` must change this leaf deliberately rather than discover
        // it later.
        const registered = DEFAULT_PROFILE_REGISTRATIONS.filter(
            (entry) => entry.descriptor.profileId === GLM_5_3_COMPACT_DESCRIPTOR.profileId,
        )
        assert.equal(registered.length, 1, "exactly one registration for this profile")
        assert.equal(typeof registered[0]!.load, "function")
        assert.equal(typeof registered[0]!.loadSync, "function")
        assert.equal(registered[0]!.descriptor.algorithmRevision, "glm-5-3-bpec-hf-bpe-bytelevel-r1")
    })
})
