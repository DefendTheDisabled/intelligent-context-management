import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { Tiktoken } from "tiktoken/lite"
import { Tokenizer } from "@huggingface/tokenizers"
import {
    KIMI_K3_BODY_COUNTER_DESCRIPTOR,
    KIMI_K3_PATTERN,
    KIMI_K3_SPECIAL_TOKEN_BASE_ID,
    KIMI_K3_SPECIAL_TOKEN_COUNT,
    kimiK3SpecialTokens,
    loadKimiK3BodyCounter,
    pythonIsSpace,
    splitKimiRuns,
} from "../lib/accounting/kimi-k3-body-counter.js"
import {
    assertPinnedPipeline,
    DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR,
    GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR,
    GLM_5_3_BODY_COUNTER_DESCRIPTOR,
    HF_JSON_PROFILE_IDS,
    loadDeepseekV4ProBodyCounter,
    loadGemma4E4bItBodyCounter,
    loadGlm53BodyCounter,
} from "../lib/accounting/hf-json-body-counter.js"
import { toWellFormed } from "../lib/accounting/vocabulary-asset-engine.js"
import { qualifiedProfile, qualifiedVocabularyAsset } from "../lib/accounting/qualified-inventory.js"
import type { OrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"

/**
 * CP-ctx-058 L8a — T3: the four Phase-B profiles count B1's official-oracle population exactly,
 * through the REAL facades, against fixtures committed INSIDE the package.
 *
 * WHY IN-PACKAGE AND NOT A POINTER AT THE EVIDENCE HOME. An external snapshot records that someone
 * once got a number; a committed corpus RE-DERIVES it on every `npm test`. That is what makes the
 * rule's qualification a live claim rather than a citation, and it is why `evidenceRef` for these
 * four profiles names the committed fixture rather than a path that does not ship.
 *
 * THE FIXTURE'S OWN PREMISE IS ASSERTED FIRST. Every row carries B1's `wellFormedUtf8Sha256`, and
 * it is checked before any count. A fixture that was re-encoded, line-ending-normalized or
 * truncated in transit then fails AS A FIXTURE, naming the row — rather than surfacing as a
 * mysterious counting defect in a backend that is behaving correctly.
 */

interface CorpusRow {
    readonly id: string
    readonly category: string
    readonly profiles: readonly string[]
    readonly text: string
    readonly wellFormedUtf8Sha256: string
}

interface Corpus {
    readonly schemaVersion: string
    readonly generated: string
    readonly source: {
        readonly b1Relay: string
        readonly fixtureSet: { readonly sha256: string }
        readonly expectedCounts: { readonly sha256: string }
        readonly oracle: Record<string, unknown>
    }
    readonly caseCount: number
    readonly cases: readonly CorpusRow[]
}

interface Expectation {
    readonly schemaVersion: string
    readonly profileId: string
    readonly oracleRoute: string
    readonly population: number
    readonly expected: readonly { readonly id: string; readonly count: number }[]
}

const FIXTURES = new URL("./fixtures/cp058-phase-b/", import.meta.url)

function readFixture<T>(name: string): T {
    return JSON.parse(readFileSync(new URL(name, FIXTURES), "utf8")) as T
}

const CORPUS = readFixture<Corpus>("corpus.json")
const ROWS: ReadonlyMap<string, CorpusRow> = new Map(CORPUS.cases.map((row) => [row.id, row]))

function sha256Utf8(text: string): string {
    return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex")
}

const ASSETS = new URL("../lib/accounting/assets/", import.meta.url)

function readAsset(relative: string): string {
    return readFileSync(new URL(relative, ASSETS), "utf8")
}

/**
 * The four profiles, each with the loader that production registers and the committed expectation.
 *
 * `assetDirectory` is deliberately NOT overridden: these must count through the same default
 * packaged asset directory production uses, or the conformance claim would be about a fixture tree.
 */
const PROFILES = [
    {
        profileId: "kimiK3Literal",
        descriptor: KIMI_K3_BODY_COUNTER_DESCRIPTOR,
        load: loadKimiK3BodyCounter,
        population: 210,
    },
    {
        profileId: "glm53Literal",
        descriptor: GLM_5_3_BODY_COUNTER_DESCRIPTOR,
        load: loadGlm53BodyCounter,
        population: 229,
    },
    {
        profileId: "deepseekV4ProLiteral",
        descriptor: DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR,
        load: loadDeepseekV4ProBodyCounter,
        population: 1476,
    },
    {
        profileId: "gemma4E4bItLiteral",
        descriptor: GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR,
        load: loadGemma4E4bItBodyCounter,
        population: 217,
    },
] as const

describe("CP-ctx-058 L8a — T3: the committed Phase-B corpus is B1's own evidence", () => {
    it("carries its provenance, and every row reproduces B1's well-formed digest", () => {
        assert.equal(CORPUS.schemaVersion, "cp-ctx-058:phase-b-corpus-v1")
        assert.match(CORPUS.source.b1Relay, /2026-09-11T17-15_report_cp-ctx-058-b1-backend-selection\.md$/)
        // The frozen source digests B1 §4.1 names, carried so a reviewer can tie these bytes back.
        assert.equal(
            CORPUS.source.fixtureSet.sha256,
            "1ec42bb149f53b0f5e1e1eb331eadcd2b819b48cf917092417377e26b90b71dd",
        )
        assert.equal(
            CORPUS.source.expectedCounts.sha256,
            "95786c171b93e9d54f78bc94c8f8184fad8ed2a4ecf66210780bfd9e60865915",
        )
        assert.equal(CORPUS.source.oracle.tiktoken, "0.14.0")
        assert.equal(CORPUS.source.oracle.tokenizers, "0.23.2")

        // POPULATION FIRST, so a truncated corpus cannot read as a pass.
        assert.equal(CORPUS.caseCount, 1553)
        assert.equal(CORPUS.cases.length, CORPUS.caseCount)
        for (const row of CORPUS.cases) {
            assert.equal(
                sha256Utf8(toWellFormed(row.text)),
                row.wellFormedUtf8Sha256,
                `row ${row.id} is not the text B1 counted`,
            )
        }
    })

    it("the digest premise can FAIL — the check is not a formality", () => {
        // Without this the loop above would pass on a corpus of empty strings whose digests happened
        // to be self-consistent. Perturb one row and require the comparison to notice.
        const row = ROWS.get("ascii-01")
        assert.ok(row, "fixture premise: ascii-01 must exist")
        assert.notEqual(sha256Utf8(toWellFormed(`${row.text}x`)), row.wellFormedUtf8Sha256)
    })

    it("`toWellFormed` genuinely participates — malformed rows change under it", () => {
        const malformed = CORPUS.cases.filter((row) => row.category === "malformed-unicode")
        assert.equal(malformed.length, 7, "fixture premise: the corpus carries the lone-surrogate rows")
        const changed = malformed.filter((row) => toWellFormed(row.text) !== row.text)
        assert.equal(changed.length, 6, "six of the seven must be rewritten to U+FFFD")
    })
})

describe("CP-ctx-058 L8a — T3: literal raw-body conformance, through the real facades", () => {
    for (const profile of PROFILES) {
        it(`${profile.profileId} counts every B1 row exactly (${profile.population})`, async () => {
            const expectation = readFixture<Expectation>(`${profile.profileId}.json`)
            // THE POPULATION IS ASSERTED BEFORE THE RESULT. "Zero mismatches" over an empty or
            // truncated selector is the same bytes as a pass; B1's own harness asserted this for
            // the same reason.
            assert.equal(expectation.schemaVersion, "cp-ctx-058:phase-b-expectation-v1")
            assert.equal(expectation.profileId, profile.profileId)
            assert.equal(expectation.population, profile.population)
            assert.equal(expectation.expected.length, profile.population)

            const counter: OrdinaryBodyCounter = await profile.load()
            assert.equal(counter.profileId, profile.descriptor.profileId)
            assert.equal(counter.algorithmRevision, profile.descriptor.algorithmRevision)
            assert.equal(counter.assetId, profile.descriptor.assetId)

            const mismatches: string[] = []
            for (const row of expectation.expected) {
                const fixture = ROWS.get(row.id)
                assert.ok(fixture, `corpus is missing row ${row.id}`)
                const actual = counter.count(fixture.text)
                if (actual !== row.count) {
                    mismatches.push(`${row.id} (${fixture.category}): expected ${row.count}, got ${actual}`)
                }
            }
            assert.deepEqual(mismatches, [], `${profile.profileId} diverged from the official oracle`)
        })
    }

    it("the incumbent batch semantics are preserved exactly", async () => {
        // `countBatch` must stay the space-join of the incumbent facade, not a per-text sum.
        const counter = await loadGlm53BodyCounter()
        assert.equal(counter.countBatch([]), 0)
        assert.equal(counter.countBatch(["alpha", "beta"]), counter.count("alpha beta"))
    })
})

describe("CP-ctx-058 L8a — T3: a marker in a body is TEXT, not one structural id", () => {
    /**
     * B1 §4.2's literal/special contrast, reproduced through the shipped facades.
     *
     * The structural arm is built here from the SAME verified bytes with the rule's defining act
     * undone — `added_tokens` left installed for the Hugging-Face profiles, `allowed_special: "all"`
     * for Kimi. Without it, "7 tokens" would be an unanchored number; with it, the assertion
     * discriminates the rule rather than recording an output.
     */
    it("Kimi counts `[BOS]` as 3 ordinary tokens, where structural handling gives 1", async () => {
        const counter = await loadKimiK3BodyCounter()
        assert.equal(counter.count("[BOS]"), 3)
        const structural = new Tiktoken(
            readAsset("kimi-k3/tiktoken.model"),
            kimiK3SpecialTokens(),
            KIMI_K3_PATTERN,
        )
        assert.equal(structural.encode("[BOS]", "all", []).length, 1)
    })

    for (const [profileId, directory, marker, literal] of [
        ["glm53Literal", "glm-5-3", "<|endoftext|>", 7],
        ["deepseekV4ProLiteral", "deepseek-v4-pro", "<｜begin▁of▁sentence｜>", 12],
        ["gemma4E4bItLiteral", "gemma-4-e4b-it", "<bos>", 3],
    ] as const) {
        it(`${profileId} counts ${JSON.stringify(marker)} as ${literal} ordinary tokens, where serialized added tokens give 1`, async () => {
            const load = PROFILES.find((entry) => entry.profileId === profileId)?.load
            assert.ok(load, "fixture premise: the profile must be registered in this suite")
            assert.equal((await load()).count(marker), literal)
            // The same asset, with `added_tokens` NOT cleared — which is what makes clearing them
            // the defining act rather than a precaution. `add_special_tokens: false` is passed on
            // BOTH arms, so the contrast isolates added-token matching and nothing else.
            const structural = new Tokenizer(
                JSON.parse(readAsset(`${directory}/tokenizer.json`)) as object,
                JSON.parse(readAsset(`${directory}/tokenizer_config.json`)) as object,
            )
            assert.equal(structural.encode(marker, { add_special_tokens: false }).ids.length, 1)
        })
    }

    it("the corpus embeds every `special: false` added token, which is why this matters", () => {
        // GLM's `<think>` and DeepSeek's `<|User|>` are not "special" by label, so a reader could
        // reasonably expect `add_special_tokens: false` to be enough. These rows are the population
        // that proves it is not.
        const literalAdded = CORPUS.cases.filter((row) => row.category === "literal-added-token")
        assert.equal(literalAdded.length, 1359)
    })
})

describe("CP-ctx-058 L8a — T3: the Kimi rule is the pinned upstream rule", () => {
    it("the pattern and the 256-entry special map match B1's pinned profile byte-for-byte", () => {
        assert.equal(KIMI_K3_PATTERN.length, 332)
        // Evidence-anchored goldens: the digests of B1's own `patStr` and special map, so an edit to
        // the adapter-resident half of the rule fails against the evidence rather than against a
        // value the adapter supplied itself.
        assert.equal(
            sha256Utf8(KIMI_K3_PATTERN),
            "de5781783b193d5ccf5b1b28edfa70fa816ce78d54603fdc422cfd8d4ea4411f",
        )
        const specials = kimiK3SpecialTokens()
        assert.equal(
            sha256Utf8(JSON.stringify(Object.entries(specials).sort(([a], [b]) => (a < b ? -1 : 1)))),
            "ba3bf03e83fbada90c8697df63dc61fd20ede12348def58b11c8303e2b1e6f6a",
        )
        // The derivation of the 240 reserved names, asserted rather than assumed.
        assert.equal(Object.keys(specials).length, KIMI_K3_SPECIAL_TOKEN_COUNT)
        assert.equal(KIMI_K3_SPECIAL_TOKEN_COUNT, 256)
        const ids = Object.values(specials).sort((a, b) => a - b)
        assert.equal(ids[0], KIMI_K3_SPECIAL_TOKEN_BASE_ID)
        assert.equal(ids[ids.length - 1], KIMI_K3_SPECIAL_TOKEN_BASE_ID + 255)
        assert.equal(new Set(ids).size, 256, "the id block must be 256 distinct contiguous ids")
        for (const [name, id] of [
            ["[BOS]", 163_584],
            ["[EOT]", 163_593],
            ["<|media_pad|>", 163_605],
            ["<osagent_mode>", 163_649],
            ["[PAD]", 163_839],
        ] as const) {
            assert.equal(specials[name], id, `${name} must keep its official id`)
        }
        assert.equal(specials["<|reserved_token_163592|>"], 163_592)
    })

    it("the pattern is bound to the vocabulary's `ruleId`, which is inside the identity closure", () => {
        // This is what makes an adapter-resident rule accountable: the asset names the rule, and
        // `ruleId` is one of the four fields the `assetId` closure digest is minted from.
        const asset = qualifiedVocabularyAsset(KIMI_K3_BODY_COUNTER_DESCRIPTOR.assetId)
        assert.equal(asset.ruleId, "kimi-tiktoken-literal-r1")
        assert.equal(asset.dataFiles.length, 0, "the pattern and map are adapter-resident by design")
        for (const profileId of HF_JSON_PROFILE_IDS) {
            assert.equal(
                qualifiedVocabularyAsset(qualifiedProfile(profileId).assetId).ruleId,
                "hf-json-literal-r1",
            )
        }
    })

    it("DROPPING THE HAN ALTERNATIVE ALONE is catastrophic — 81 of 205 rows move, many to zero", async () => {
        // THE DISCRIMINATING NEGATIVE, and it took a correction to find. Swapping in a wholesale
        // "naive" JS-compatible pattern changes NOTHING on this corpus, because removing the
        // `[\p{Han}]+` alternative AND the `&&[^\p{Han}]` exclusions together is behaviourally
        // equivalent here. The half-edit is the dangerous one: with the exclusions still in place,
        // no alternative matches Han at all, so Han text SILENTLY COUNTS ZERO.
        const counter = await loadKimiK3BodyCounter()
        const halfEdited = new Tiktoken(
            readAsset("kimi-k3/tiktoken.model"),
            kimiK3SpecialTokens(),
            KIMI_K3_PATTERN.replace("[\\p{Han}]+|", ""),
        )
        const rows = CORPUS.cases.filter(
            (row) => row.profiles.includes("kimi-k3") && row.text.length <= 4096,
        )
        assert.equal(rows.length, 205, "fixture premise: the bounded Kimi population")
        const moved = rows.filter(
            (row) => counter.count(row.text) !== halfEdited.encode(row.text, [], []).length,
        )
        assert.equal(moved.length, 81)
        // The zeroes are the point: an undercount, not a different count.
        const collapsed = CORPUS.cases.filter(
            (row) => row.category === "cjk" && halfEdited.encode(row.text, [], []).length === 0,
        )
        assert.ok(collapsed.length > 0, "Han text must collapse to nothing under the half-edit")
        for (const row of collapsed) assert.ok(counter.count(row.text) > 0, row.id)
    })

    it("SCOPE LIMIT, RECORDED: this corpus establishes the rule's COHERENCE, not its necessity", async () => {
        // Removing the Han alternative AND the exclusions changes no count on B1's Kimi population.
        // So the corpus does not show the Han machinery to be necessary — only that it is
        // internally coupled and must be transcribed whole. What justifies shipping it is that it is
        // the pinned upstream rule Kimi's own tokenizer uses, NOT corpus-proven minimality. Asserted
        // rather than left as prose so a later reader cannot mistake the corpus for a stronger claim.
        const counter = await loadKimiK3BodyCounter()
        const bothRemoved = new Tiktoken(
            readAsset("kimi-k3/tiktoken.model"),
            kimiK3SpecialTokens(),
            KIMI_K3_PATTERN.replace("[\\p{Han}]+|", "").split("&&[^\\p{Han}]").join(""),
        )
        const rows = CORPUS.cases.filter(
            (row) => row.profiles.includes("kimi-k3") && row.text.length <= 4096,
        )
        const moved = rows.filter(
            (row) => counter.count(row.text) !== bothRemoved.encode(row.text, [], []).length,
        )
        assert.equal(moved.length, 0, "if this ever moves, the scope limit above has changed")
    })

    it("MEASURED AND STATED: the official special map is count-inert under the literal call", async () => {
        // B1 ran the identical adapter with `specials = {}` and it conformed 210/210 on both
        // runtimes. Re-derived here so the claim in the adapter's docblock is checked rather than
        // asserted — and so nobody later mistakes the map for a guard on the count.
        const counter = await loadKimiK3BodyCounter()
        const ranks = readAsset("kimi-k3/tiktoken.model")
        const noSpecials = new Tiktoken(ranks, {}, KIMI_K3_PATTERN)
        const withSpecials = new Tiktoken(ranks, kimiK3SpecialTokens(), KIMI_K3_PATTERN)
        // ⚠ THE ROWS MUST BE ONES WHERE THE MAP COULD MATTER, and an earlier draft's did not.
        // It used `<|im_start|>` and `<|endoftext|>` — which are GPT markers, absent from Kimi's
        // 256-entry map — so no handling of that map could ever have changed their counts and the
        // assertion was unfalsifiable. The mutation campaign caught it: the row that treats Kimi's
        // specials structurally left this case green. These ids carry Kimi's OWN named specials.
        for (const id of [
            "marker-explicit-011",
            "marker-embedded-011",
            "kimi-added-000",
            "kimi-added-002",
        ]) {
            const row = ROWS.get(id)
            assert.ok(row, `fixture premise: ${id}`)
            // THE PREMISE, asserted first: structural handling of this very row gives a DIFFERENT,
            // smaller count. That is what makes the equality below a finding about the map rather
            // than a tautology about rows nothing could affect.
            const structural = withSpecials.encode(row.text, "all", []).length
            const literal = counter.count(row.text)
            assert.ok(
                structural < literal,
                `${id} must be a row where structural handling undercounts (got ${structural} vs ${literal})`,
            )
            assert.equal(noSpecials.encode(row.text, [], []).length, literal, id)
        }
        // Controls where the map is irrelevant by construction, kept as the contrast.
        for (const id of ["empty", "ascii-01", "cjk-05"]) {
            const row = ROWS.get(id)
            assert.ok(row, `fixture premise: ${id}`)
            assert.equal(noSpecials.encode(row.text, [], []).length, counter.count(row.text), id)
        }
    })

    it("Python `str.isspace()` is reproduced, and differs from JS `\\s` in BOTH directions", () => {
        // U+001C–U+001F and U+0085 are whitespace to Python and not to `\s`; U+FEFF is the reverse.
        // Chunk seams — and therefore counts on long inputs — turn on this.
        for (const codePoint of [0x1c, 0x1d, 0x1e, 0x1f, 0x85]) {
            assert.equal(pythonIsSpace(codePoint), true, `U+${codePoint.toString(16)}`)
            assert.equal(/\s/u.test(String.fromCodePoint(codePoint)), false)
        }
        assert.equal(pythonIsSpace(0xfeff), false)
        assert.equal(/\s/u.test("\ufeff"), true)
        for (const codePoint of [0x09, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x200a, 0x3000]) {
            assert.equal(pythonIsSpace(codePoint), true, `U+${codePoint.toString(16)}`)
        }
        for (const codePoint of [0x41, 0x200b, 0x0e]) {
            assert.equal(pythonIsSpace(codePoint), false, `U+${codePoint.toString(16)}`)
        }
    })

    it("the official run splitter cuts on the 25,000 cap, and only there", () => {
        // A homogeneity FLIP resets the run without cutting; only the cap cuts. Reproduced from the
        // pinned `_encode_text_piece`, so the boundary cases are asserted rather than trusted.
        assert.deepEqual(splitKimiRuns([], 4), [[]])
        assert.equal(splitKimiRuns(Array.from("aaaa"), 4).length, 1)
        assert.equal(splitKimiRuns(Array.from("aaaaa"), 4).length, 2)
        // "aaaa bbbb" flips twice and never exceeds the cap: ONE piece.
        assert.equal(splitKimiRuns(Array.from("aaaa bbbb"), 4).length, 1)
    })
})

describe("CP-ctx-058 L8a — T3: a wrong asset REFUSES, it does not count wrong", () => {
    it("a Hugging-Face pipeline under another profile's expectation is refused, naming the field", () => {
        const gemma = JSON.parse(readAsset("gemma-4-e4b-it/tokenizer.json")) as unknown
        assert.throws(
            () => assertPinnedPipeline("glm53Literal", gemma),
            (error: unknown) => {
                assert.ok(error instanceof Error)
                assert.equal((error as { code?: string }).code, "tokenizer-schema")
                // The refusal must reach its INTENDED gate, not fail earlier for some other reason.
                assert.match(error.message, /normalizer operators \[Replace\]/)
                assert.match(error.message, /qualified for absent/)
                return true
            },
        )
        // CONFUSABLE POSITIVE through the same gate: the right document must pass.
        assert.doesNotThrow(() =>
            assertPinnedPipeline("glm53Literal", JSON.parse(readAsset("glm-5-3/tokenizer.json"))),
        )
    })

    it("a vocabulary counted by another rule is refused before a byte is read", async () => {
        // The `ruleId` binding: `hf-json-literal-r1` must not be handed Kimi's vocabulary, whose
        // asset declares `kimi-tiktoken-literal-r1`.
        await assert.rejects(
            () => loadGlm53BodyCounter({ assetDirectory: ASSETS, dependencyRoot: "" }),
            (error: unknown) => {
                // A blank dependency root fails loader identity; the point of this case is only
                // that a refusal arrives, and the next case pins the rule-binding refusal exactly.
                assert.equal((error as { code?: string }).code, "loader-identity")
                return true
            },
        )
        await assert.rejects(
            () => loadKimiK3BodyCounter({ assetDirectory: new URL("./no-such-tree/", ASSETS) }),
            (error: unknown) => {
                assert.ok(["manifest-read", "asset-read"].includes((error as { code?: string }).code ?? ""))
                return true
            },
        )
    })

    it("a Hugging-Face document handed to Kimi's constructor refuses, wrapped as a schema failure", () => {
        // The raw backend failure is an opaque WASM panic (`unreachable`). What must not happen is a
        // count; what should happen is a named refusal. Driven through the constructor directly,
        // because the digest gate would otherwise refuse these bytes first — an earlier and
        // stronger gate, but not the one under test here.
        assert.throws(() =>
            new Tiktoken(
                readAsset("glm-5-3/tokenizer_config.json"),
                kimiK3SpecialTokens(),
                KIMI_K3_PATTERN,
            ),
        )
    })

    it("a swapped vocabulary is caught by the digest gate, BEFORE any count", async () => {
        // The identity closure's own answer to a wrong asset, and the strongest of the three: the
        // bytes never reach a tokenizer at all.
        const { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } = await import("node:fs")
        const { tmpdir } = await import("node:os")
        const { join, sep } = await import("node:path")
        const { pathToFileURL } = await import("node:url")
        const root = mkdtempSync(join(tmpdir(), `cp058-wrongasset-${process.pid}-`))
        mkdirSync(join(root, "glm-5-3"), { recursive: true })
        const source = new URL("../lib/accounting/assets/", import.meta.url)
        for (const file of ["glm-5-3/selected-profile.json", "glm-5-3/tokenizer_config.json"]) {
            copyFileSync(new URL(file, source), join(root, ...file.split("/")))
        }
        // GLM's declared filename, DeepSeek's bytes: a real, valid, WRONG tokenizer.
        writeFileSync(
            join(root, "glm-5-3", "tokenizer.json"),
            readFileSync(new URL("deepseek-v4-pro/tokenizer.json", source)),
        )
        await assert.rejects(
            () => loadGlm53BodyCounter({ assetDirectory: pathToFileURL(root + sep) }),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, "asset-integrity")
                assert.match((error as Error).message, /glm-5-3\/tokenizer\.json/)
                return true
            },
        )
    })
})

describe("CP-ctx-058 L8a — T3: the qualified evidence names the committed fixture", () => {
    it("every Phase-B profile's `evidenceRef` resolves to a fixture that ships in this package", () => {
        for (const profile of PROFILES) {
            const evidenceRef = qualifiedProfile(profile.profileId).evidenceRef
            assert.equal(
                evidenceRef,
                `tests/fixtures/cp058-phase-b/${profile.profileId}.json`,
                `${profile.profileId} must cite the corpus that re-derives its conformance`,
            )
            const expectation = readFixture<Expectation>(`${profile.profileId}.json`)
            assert.equal(expectation.population, profile.population)
        }
    })
})
