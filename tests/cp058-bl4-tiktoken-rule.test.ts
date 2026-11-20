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
    loadDeepseekV4ProCompactCounterSync,
} from "../lib/accounting/deepseek-v4-pro-compact.js"
import {
    GEMMA_4_E4B_IT_COMPACT_ARTIFACT,
    loadGemma4E4bItCompactCounterSync,
} from "../lib/accounting/gemma-4-e4b-it-compact.js"
import { GLM_5_3_COMPACT_ARTIFACT, loadGlm53CompactCounterSync } from "../lib/accounting/glm-5-3-compact.js"
import {
    KIMI_K3_COMPACT_ARTIFACT,
    KIMI_K3_COMPACT_DESCRIPTOR,
    loadKimiK3CompactCounter,
    loadKimiK3CompactCounterSync,
} from "../lib/accounting/kimi-k3-compact.js"
import { DEFAULT_PROFILE_REGISTRATIONS } from "../lib/accounting/registry.js"
import { qualifiedVocabularyAsset } from "../lib/accounting/qualified-inventory.js"
import { resetVocabularyEngineCachesForTests, vocabularyEngineTelemetry } from "../lib/accounting/vocabulary-engine.js"

/**
 * CP-ctx-058 Phase B, landing B-L4 — Kimi K3 and the `tiktoken` rule.
 *
 * WHAT THIS FILE GUARDS THAT THE OTHER THREE DO NOT. Rule 3 is not a variant of HuggingFace BPE: it
 * keys ranks by BYTE STRING rather than by id pair, so it packs the whole vocabulary, runs its own
 * merge, and reproduces the pinned wrapper's chunking. Each of those is a separate way to be wrong
 * and each has its own leaf below.
 *
 * ⚠ ONE THING CONFORMANCE CANNOT GUARD HERE, stated so a later reader does not infer a protection
 * that is not there: the whole-piece short-circuit is COUNT-INERT for this vocabulary. Every one of
 * the 163,584 surfaces reconstructs to exactly one symbol under plain BPE, so removing the
 * short-circuit changes no count and kills nothing. That is measured, not assumed, and it is the
 * OPPOSITE of GLM, whose 893-surface set genuinely changes counts.
 */
const FIXTURES = path.join(import.meta.dirname, "fixtures", "cp058-phase-b")
const ASSET_DIR = path.join(import.meta.dirname, "..", "lib", "accounting", "assets")

const wellFormed = (s: string): string => (s as string & { toWellFormed(): string }).toWellFormed()
const sha = (b: Uint8Array | string) =>
    createHash("sha256")
        .update(typeof b === "string" ? Buffer.from(b, "utf8") : b)
        .digest("hex")

const corpus = JSON.parse(readFileSync(path.join(FIXTURES, "corpus.json"), "utf8")) as {
    cases: { id: string; text: string; wellFormedUtf8Sha256: string }[]
}
const expectations = JSON.parse(readFileSync(path.join(FIXTURES, "kimiK3Literal.json"), "utf8")) as {
    population: number
    expected: { id: string; count: number }[]
}
const byId = new Map(corpus.cases.map((c) => [c.id, c]))

const HEAD = 24 + 1024
const FLAG_TIKTOKEN_RANKS = 16
const NO = 0xffffffff

/** The packed table, decompressed exactly as the loader does. */
function table(relativeFile: string): Buffer {
    const container = readFileSync(path.join(ASSET_DIR, relativeFile))
    return Buffer.from(zstdDecompressSync(container.subarray(4)))
}

/**
 * Read rule 3's trailing section straight out of the SHIPPED table.
 *
 * Parsed from the bytes rather than re-derived from `tiktoken.model`: the bytes are what the engine
 * binds, so they are what a guard should read. Mirrors the layout declared in
 * `tools/bpec-wasm/src/lib.rs`, so a layout change that forgot this file fails here.
 */
function ranksSection(
    buf: Buffer,
): { surfaces: Buffer[]; ranks: number[]; blobBytes: number; outerChunk: number; maxRun: number } | null {
    if ((buf[6]! & FLAG_TIKTOKEN_RANKS) === 0) return null
    const preBytes = buf.readUInt32LE(20)
    const charCount = buf.readUInt32LE(12)
    const mergeCount = buf.readUInt32LE(16)
    const at = HEAD + preBytes + charCount * 8 + mergeCount * 16
    const count = buf.readUInt32LE(at)
    const blobBytes = buf.readUInt32LE(at + 4)
    const outerChunk = buf.readUInt32LE(at + 8)
    const maxRun = buf.readUInt32LE(at + 12)
    const offsets = at + 16
    const ranksAt = offsets + (count + 1) * 4
    const blob = ranksAt + count * 4
    const surfaces: Buffer[] = []
    const ranks: number[] = []
    for (let i = 0; i < count; i++) {
        surfaces.push(
            buf.subarray(blob + buf.readUInt32LE(offsets + i * 4), blob + buf.readUInt32LE(offsets + (i + 1) * 4)),
        )
        ranks.push(buf.readUInt32LE(ranksAt + i * 4))
    }
    return { surfaces, ranks, blobBytes, outerChunk, maxRun }
}

/** Copy the whole shipped asset closure into a scratch root, so a control can perturb one file. */
function stageAssets(label: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), `icm-bl4-${label}-`))
    for (const sub of ["gemma-4-e4b-it", "deepseek-v4-pro", "glm-5-3", "kimi-k3"]) {
        mkdirSync(path.join(dir, sub), { recursive: true })
    }
    for (const file of [
        "bpec_wasm.wasm",
        "bpec-wasm.json",
        "gemma-4-e4b-it/selected-profile.json",
        "deepseek-v4-pro/selected-profile.json",
        "glm-5-3/selected-profile.json",
        "kimi-k3/selected-profile.json",
        GEMMA_4_E4B_IT_COMPACT_ARTIFACT.file,
        DEEPSEEK_V4_PRO_COMPACT_ARTIFACT.file,
        GLM_5_3_COMPACT_ARTIFACT.file,
        KIMI_K3_COMPACT_ARTIFACT.file,
    ]) {
        copyFileSync(path.join(ASSET_DIR, file), path.join(dir, file))
    }
    return dir
}

describe("CP-ctx-058 B-L4 — Kimi K3 and the `tiktoken` rule through the compact core facade", () => {
    it("PREMISE: the Kimi oracle is the population and the text it declares", () => {
        // Asserted BEFORE any consumer assertion, so a truncated or re-generated fixture fails as a
        // premise rather than quietly shrinking every count-based leaf below it.
        assert.equal(expectations.expected.length, expectations.population, "declared population must match rows")
        assert.equal(expectations.population, 210)
        let resolved = 0
        for (const row of expectations.expected) {
            const c = byId.get(row.id)
            assert.ok(c, `oracle row ${row.id} must resolve against the shared corpus`)
            assert.equal(sha(wellFormed(c.text)), c.wellFormedUtf8Sha256, `${row.id} text must match its digest`)
            resolved++
        }
        assert.equal(resolved, 210)
    })

    it("counts all 210 oracle rows exactly, through the registered facade", () => {
        const counter = loadKimiK3CompactCounterSync()
        const failures: { id: string; want: number; got: number }[] = []
        for (const row of expectations.expected) {
            const got = counter.count(byId.get(row.id)!.text)
            if (got !== row.count) failures.push({ id: row.id, want: row.count, got })
        }
        assert.deepEqual(failures, [], "every oracle row must count exactly")
    })

    it("the async Kimi facade returns the same counts as the sync one", async () => {
        const sync = loadKimiK3CompactCounterSync()
        const async_ = await loadKimiK3CompactCounter()
        for (const row of expectations.expected.slice(0, 40)) {
            const text = byId.get(row.id)!.text
            assert.equal(async_.count(text), sync.count(text), `${row.id} must agree across load paths`)
        }
    })

    it("THE WHOLE VOCABULARY IS PACKED: 163,584 surfaces and 1,105,983 bytes, pinned from the shipped table", () => {
        // The DD-4 disclosure as a product fact rather than a commit message. GLM packs a 893-entry
        // REDUCTION; rule 3 cannot reduce, because the merge loop looks up arbitrary slices of the
        // body and there is no id-pair form of that question.
        const section = ranksSection(table(KIMI_K3_COMPACT_ARTIFACT.file))
        assert.ok(section, "the shipped Kimi table must carry the ranks section")
        assert.equal(section.surfaces.length, 163_584)
        assert.equal(section.blobBytes, 1_105_983)
        assert.equal(section.surfaces.reduce((n, s) => n + s.length, 0), 1_105_983)
        // All 256 single bytes present: tiktoken seeds them and has no byte-fallback path.
        assert.equal(section.surfaces.filter((s) => s.length === 1).length, 256)
        // Ranks are the contiguous ids 0..N-1, and none may collide with the absent sentinel.
        assert.equal(new Set(section.ranks).size, 163_584)
        assert.equal(Math.min(...section.ranks.slice(0, 1000)) >= 0, true)
        assert.equal(section.ranks.includes(NO), false)
        // Byte-lexicographic ascent is the binary search's precondition.
        for (let i = 1; i < section.surfaces.length; i += 997) {
            assert.ok(Buffer.compare(section.surfaces[i - 1]!, section.surfaces[i]!) < 0)
        }
    })

    it("RULE 3 CARRIES NO MERGES TABLE AND NO BYTE IDS, pinned from the shipped table", () => {
        // The defining shape difference. tiktoken has no merges list at all, and rule 3's initial
        // symbols are byte POSITIONS rather than ids, so both fields must be explicitly unused — a
        // table carrying either would be claiming a structure its rule cannot consult.
        const buf = table(KIMI_K3_COMPACT_ARTIFACT.file)
        assert.equal(buf[5], 3, "header rule byte")
        assert.equal(buf.readUInt32LE(12), 0, "charCount")
        assert.equal(buf.readUInt32LE(16), 0, "mergeCount")
        assert.equal(buf.readUInt32LE(8), NO, "unkId")
        for (let b = 0; b < 256; b++) assert.equal(buf.readUInt32LE(24 + b * 4), NO, `byteIds[${b}]`)
    })

    it("THE CHUNK CONSTANTS TRAVEL IN THE TABLE: 400,000 code points and a 25,000 run cap", () => {
        // Chunking is part of the counting rule, not a performance detail — it decides where
        // pre-tokens can form. The constants are extracted from the pinned `tokenization_kimi.py`
        // rather than hard-coded in the engine, so a tiktoken model without the wrapper ships 0/0.
        const section = ranksSection(table(KIMI_K3_COMPACT_ARTIFACT.file))!
        assert.equal(section.outerChunk, 400_000)
        assert.equal(section.maxRun, 25_000)
    })

    it("BOTH CHUNK SEAMS ARE EXERCISED BY THE ORACLE, and their counts are pinned", () => {
        // Contradicting the expectation that a corpus of median 17 code points cannot reach the
        // seams: one row is 400,100 code points (100 past the outer seam) and another holds a
        // 90,000-point homogeneous run against the 25,000 cap. Both counts are pinned here because
        // perturbing either constant moves exactly these rows — measured identically by the Python
        // oracle and by the engine.
        const counter = loadKimiK3CompactCounterSync()
        const outer = byId.get("kimi-official-400k-seam")!
        const run = byId.get("long-cjk-256k-plus")!
        assert.equal(Array.from(wellFormed(outer.text)).length, 400_100, "the outer-seam row's code points")
        assert.equal(counter.count(outer.text), 133_368)
        assert.equal(counter.count(run.text), 78_750)
    })

    it("THE WHOLE-PIECE SHORT-CIRCUIT IS COUNT-INERT, which is why nothing below guards it", () => {
        // GLM's equivalent leaf proves `ignore_merges` is REACHED, because for GLM it changes counts.
        // For Kimi it cannot: every packed surface reconstructs to one symbol under plain BPE anyway,
        // so this leaf records the consequence rather than a protection. Sampled over ASCII-letter
        // surfaces, which the pattern keeps whole as a single pre-token.
        const section = ranksSection(table(KIMI_K3_COMPACT_ARTIFACT.file))!
        const counter = loadKimiK3CompactCounterSync()
        let checked = 0
        for (const surface of section.surfaces) {
            if (surface.length < 3 || !/^[A-Za-z]+$/.test(surface.toString("latin1"))) continue
            assert.equal(counter.count(surface.toString("latin1")), 1, `${surface.toString("latin1")} must be 1 token`)
            if (++checked >= 500) break
        }
        assert.ok(checked >= 200, `expected a usable sample of whole-pre-token surfaces, got ${checked}`)
    })

    it("THE TABLE'S OWN RULE BYTE AGREES WITH ITS INVENTORY ENTRY", () => {
        // The invariant `bindInstance` now enforces between the inventory's declared rule and the
        // table header `count_text` dispatches on. The NEGATIVE arm — a disagreement being refused —
        // is covered by mutation row b1k, which cannot be expressed here because the digest gate
        // would reject a patched table before the rule comparison is ever reached.
        const asset = qualifiedVocabularyAsset(KIMI_K3_COMPACT_DESCRIPTOR.assetId)
        assert.equal(asset.ruleId, "tiktoken-r1")
        assert.equal(table(KIMI_K3_COMPACT_ARTIFACT.file)[5], 3)
    })

    it("shares ONE compiled module across FOUR vocabularies, binding an instance for each", () => {
        resetVocabularyEngineCachesForTests()
        assert.deepEqual(
            { m: vocabularyEngineTelemetry().modules, i: vocabularyEngineTelemetry().instances },
            { m: 0, i: 0 },
            "PREMISE: the reset actually cleared the caches",
        )
        loadGemma4E4bItCompactCounterSync()
        loadDeepseekV4ProCompactCounterSync()
        loadGlm53CompactCounterSync()
        loadKimiK3CompactCounterSync()
        const t = vocabularyEngineTelemetry()
        assert.equal(t.modules, 1, "four vocabularies on one engine must compile it ONCE")
        assert.equal(t.instances, 4, "each vocabulary binds its own instance — the table is module state")
        assert.equal(t.cachedVocabularies, 4)
    })

    it("FAILURE IS VOCABULARY-LOCAL across FOUR vocabularies on one engine", () => {
        resetVocabularyEngineCachesForTests()
        const dir = stageAssets("shared-engine")
        writeFileSync(path.join(dir, KIMI_K3_COMPACT_ARTIFACT.file), Buffer.alloc(64))
        const assetDirectory = pathToFileURL(`${dir}${path.sep}`)
        assert.throws(
            () => loadKimiK3CompactCounterSync({ assetDirectory }),
            /integrity mismatch/,
            "a corrupt Kimi table must be refused at the digest gate",
        )
        assert.ok(loadGemma4E4bItCompactCounterSync({ assetDirectory }).count("the quick brown fox") > 0)
        assert.ok(loadDeepseekV4ProCompactCounterSync({ assetDirectory }).count("the quick brown fox") > 0)
        assert.ok(loadGlm53CompactCounterSync({ assetDirectory }).count("the quick brown fox") > 0)
    })

    it("FAILURE IS DEPENDENCY-LOCAL: a broken ENGINE disables all four, and not Claude", () => {
        resetVocabularyEngineCachesForTests()
        const dir = stageAssets("broken-engine")
        writeFileSync(path.join(dir, "bpec_wasm.wasm"), Buffer.alloc(64))
        const assetDirectory = pathToFileURL(`${dir}${path.sep}`)
        for (const load of [
            loadKimiK3CompactCounterSync,
            loadGlm53CompactCounterSync,
            loadGemma4E4bItCompactCounterSync,
            loadDeepseekV4ProCompactCounterSync,
        ]) {
            assert.throws(() => load({ assetDirectory }), /integrity mismatch/)
        }
        assert.ok(loadClaudeUtokV5OpusCounterSync().count("the quick brown fox") > 0)
    })

    it("Kimi is registered once in the default registry, with its loaders and algorithm revision", () => {
        // Registration only. Which routes count with this profile is asserted with the model
        // registrations (cp058-bl6-hosted-parity-promotion, cp058-route-first-registry).
        const registered = DEFAULT_PROFILE_REGISTRATIONS.filter(
            (entry) => entry.descriptor.profileId === KIMI_K3_COMPACT_DESCRIPTOR.profileId,
        )
        assert.equal(registered.length, 1, "exactly one registration for this profile")
        assert.equal(typeof registered[0]!.load, "function")
        assert.equal(typeof registered[0]!.loadSync, "function")
        assert.equal(registered[0]!.descriptor.algorithmRevision, "kimi-k3-bpec-tiktoken-r1")
    })
})
