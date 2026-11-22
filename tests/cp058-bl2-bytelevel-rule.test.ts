import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { describe, it } from "node:test"
import {
    DEEPSEEK_V4_PRO_COMPACT_ARTIFACT,
    DEEPSEEK_V4_PRO_COMPACT_DESCRIPTOR,
    loadDeepseekV4ProCompactCounter,
    loadDeepseekV4ProCompactCounterSync,
} from "../lib/accounting/deepseek-v4-pro-compact.js"
import {
    GEMMA_4_E4B_IT_COMPACT_ARTIFACT,
    GEMMA_4_E4B_IT_COMPACT_DESCRIPTOR,
    loadGemma4E4bItCompactCounterSync,
} from "../lib/accounting/gemma-4-e4b-it-compact.js"
import { DEFAULT_PROFILE_REGISTRATIONS } from "../lib/accounting/registry.js"
import { qualifiedVocabularyAsset, qualifiedVocabularyLoader } from "../lib/accounting/qualified-inventory.js"
import {
    resetVocabularyEngineCachesForTests,
    vocabularyEngineTelemetry,
} from "../lib/accounting/vocabulary-engine.js"

/**
 * CP-ctx-058 Phase B, B-L2 — rule 2 (`hf-bpe-bytelevel`) and DeepSeek V4 Pro, through the REAL path.
 *
 * WHAT THIS FILE PINS THAT B-L1's DOES NOT. B-L1 already covers the digest gates, the manifest
 * derivation and the loader edge, and repeating those here would report coverage twice rather than
 * adding any. The claims below are the ones that only become true — or only become TESTABLE — when a
 * SECOND rule and a SECOND vocabulary exist on one engine:
 *
 *   - one compiled module serving two bound instances (B-L1 could assert the shape with one model,
 *     but not that sharing actually happens ACROSS models);
 *   - rule dispatch per table rather than per artifact, shown by the two profiles disagreeing on the
 *     same text;
 *   - the rule binding covering two distinct rule numbers, which is what makes a dropped rule
 *     observable at all (with one rule implemented, removing the check is semantically inert — the
 *     only pairing available is the correct one, so a removal mutation scores as a survivor while
 *     proving nothing);
 *   - failure isolation between two vocabularies that SHARE an engine, which is strictly stronger
 *     than B-L1's isolation from a different engine kind.
 *
 * Conformance across runtimes, artifact cost and merge-order controls remain the measurement
 * harness's job (`testing/model-tokenizers/cp-ctx-058/measure-compact-core.mjs`), for the reason
 * B-L1 recorded: the packed table's bytes are pinned in the inventory, so a perturbed-but-VALID table
 * cannot be driven through this path at all.
 */

const FIXTURES = path.join(import.meta.dirname, "fixtures", "cp058-phase-b")
const ASSET_DIR = path.join(import.meta.dirname, "..", "lib", "accounting", "assets")

const sha = (b: Uint8Array | string) =>
    createHash("sha256")
        .update(typeof b === "string" ? Buffer.from(b, "utf8") : b)
        .digest("hex")

/** ES2024 `toWellFormed` against this package's older `lib` target — see B-L1's note on why. */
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
    readFileSync(path.join(FIXTURES, "deepseekV4ProLiteral.json"), "utf8"),
) as { population: number; expected: Expectation[] }
const byId = new Map(corpus.cases.map((c) => [c.id, c]))

/** Copy the whole shipped asset closure into a scratch root, so a control can perturb one file. */
function stageAssets(label: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), `icm-bl2-${label}-`))
    for (const sub of ["gemma-4-e4b-it", "deepseek-v4-pro"]) {
        mkdirSync(path.join(dir, sub), { recursive: true })
    }
    for (const file of [
        "bpec_wasm.wasm",
        "bpec-wasm.json",
        "gemma-4-e4b-it/selected-profile.json",
        "deepseek-v4-pro/selected-profile.json",
        GEMMA_4_E4B_IT_COMPACT_ARTIFACT.file,
        DEEPSEEK_V4_PRO_COMPACT_ARTIFACT.file,
    ]) {
        copyFileSync(path.join(ASSET_DIR, file), path.join(dir, file))
    }
    return dir
}

describe("CP-ctx-058 B-L2 — DeepSeek V4 Pro and rule 2 through the compact core facade", () => {
    // NAMED FOR ITS MODEL, not "the oracle", because B-L1's file carries a leaf whose name would
    // otherwise be byte-identical. The mutation harness keys `expectKills` on leaf NAMES, so two
    // leaves sharing one name make every row that touches either of them ambiguous.
    it("PREMISE: the DeepSeek oracle is the population and the text it declares", () => {
        // Asserted BEFORE any consumer assertion. A truncated or re-generated fixture must fail as a
        // FIXTURE here, never read downstream as a conformance pass over fewer rows.
        assert.equal(expectations.expected.length, expectations.population)
        assert.equal(expectations.population, 1476)
        let checked = 0
        for (const row of expectations.expected) {
            const c = byId.get(row.id)
            assert.ok(c, `corpus row missing: ${row.id}`)
            assert.equal(sha(wellFormed(c.text)), c.wellFormedUtf8Sha256, `row ${row.id} text digest`)
            checked += 1
        }
        assert.equal(checked, 1476)
    })

    it("counts all 1,476 oracle rows exactly, through the registered facade", () => {
        const counter = loadDeepseekV4ProCompactCounterSync()
        assert.deepEqual(
            {
                profileId: counter.profileId,
                algorithmRevision: counter.algorithmRevision,
                assetId: counter.assetId,
            },
            {
                profileId: DEEPSEEK_V4_PRO_COMPACT_DESCRIPTOR.profileId,
                algorithmRevision: DEEPSEEK_V4_PRO_COMPACT_DESCRIPTOR.algorithmRevision,
                assetId: DEEPSEEK_V4_PRO_COMPACT_DESCRIPTOR.assetId,
            },
        )
        const failures: { id: string; expected: number; got: number }[] = []
        for (const row of expectations.expected) {
            const got = counter.count(wellFormed(byId.get(row.id)!.text))
            if (got !== row.count) failures.push({ id: row.id, expected: row.count, got })
        }
        assert.deepEqual(failures, [], `mismatched rows: ${JSON.stringify(failures.slice(0, 5))}`)
    })

    it("the async DeepSeek facade returns the same counts as the sync one", async () => {
        const [a, b] = [loadDeepseekV4ProCompactCounterSync(), await loadDeepseekV4ProCompactCounter()]
        for (const row of expectations.expected.slice(0, 40)) {
            const text = wellFormed(byId.get(row.id)!.text)
            assert.equal(a.count(text), b.count(text))
            assert.equal(a.count(text), row.count)
        }
    })

    it("shares ONE compiled module across TWO vocabularies, binding an instance for each", () => {
        // THE CLAIM B-L1 COULD NOT FINISH. With one model, `modules: 1, instances: 1` is consistent
        // both with sharing and with compiling per vocabulary — the two hypotheses are
        // indistinguishable. A second vocabulary separates them: sharing predicts 1 and 2, while
        // compiling per vocabulary predicts 2 and 2. That is the whole reason the compiled module is
        // cached by ENGINE asset rather than by profile, and it is what makes a second model cost a
        // table rather than a compile.
        resetVocabularyEngineCachesForTests()
        assert.deepEqual(
            { m: vocabularyEngineTelemetry().modules, i: vocabularyEngineTelemetry().instances },
            { m: 0, i: 0 },
            "PREMISE: the reset actually cleared the caches",
        )
        loadGemma4E4bItCompactCounterSync()
        loadDeepseekV4ProCompactCounterSync()
        const t = vocabularyEngineTelemetry()
        assert.equal(t.modules, 1, "two vocabularies on one engine must compile it ONCE")
        assert.equal(t.instances, 2, "each vocabulary binds its own instance — the table is module state")
        assert.equal(t.cachedModules, 1)
        assert.equal(t.cachedVocabularies, 2)
    })

    it("both vocabularies execute through the SAME engine asset, under DIFFERENT rules", () => {
        const gemma = qualifiedVocabularyAsset(GEMMA_4_E4B_IT_COMPACT_DESCRIPTOR.assetId)
        const deepseek = qualifiedVocabularyAsset(DEEPSEEK_V4_PRO_COMPACT_DESCRIPTOR.assetId)
        // The architectural claim of Phase B, as a product fact: adding a model shipped a data file,
        // not a second binary, because the rule travels in the table header.
        assert.equal(deepseek.loaderAssetId, gemma.loaderAssetId)
        assert.equal(qualifiedVocabularyLoader(deepseek.assetId).kind, "wasm")
        assert.equal(gemma.ruleId, "hf-bpe-spm-r1")
        assert.equal(deepseek.ruleId, "hf-bpe-bytelevel-r1")
        assert.notEqual(gemma.ruleId, deepseek.ruleId)
        // Identity is minted from the closure, which includes `loaderAssetId` — so a shared engine
        // means a re-built engine re-mints BOTH vocabularies, automatically rather than by anyone
        // remembering to.
        assert.equal(deepseek.assetId, `vocabulary-sha256:${deepseek.closureSha256}`)
        assert.notEqual(gemma.assetId, deepseek.assetId)
    })

    it("DISPATCHES PER TABLE: the two rules disagree on the same text", () => {
        // The cheapest available discriminator that rule selection is real. If one artifact counted
        // both tables under a single rule, or the loader bound the wrong table, these would tend to
        // coincide. They must not, because the rules initialise differently: rule 1 normalises spaces
        // to U+2581 and treats the body as one BPE word over code points, while rule 2 splits on a
        // regex chain and initialises one symbol per BYTE.
        //
        // Stated as inequality rather than against literal numbers on purpose: the literals live in
        // the two oracles, which are the authority for what each rule counts. Pinning them again here
        // would duplicate an expectation, and a duplicate that drifts is worse than none.
        const gemma = loadGemma4E4bItCompactCounterSync()
        const deepseek = loadDeepseekV4ProCompactCounterSync()
        const probes = [
            "The quick brown fox jumps over the lazy dog, 1234 times!",
            "def f(x):\n    return x ** 2  # comment\n",
            "这是一个测试，包含中文字符と日本語のテキスト。",
        ]
        let differing = 0
        for (const text of probes) {
            const a = gemma.count(text)
            const b = deepseek.count(text)
            assert.ok(a > 0 && b > 0, `both rules must count ${JSON.stringify(text)}`)
            if (a !== b) differing += 1
        }
        assert.equal(differing, probes.length, "every probe must distinguish the two rules")
    })

    it("FAILURE IS VOCABULARY-LOCAL even when the engine is SHARED", () => {
        // STRICTLY STRONGER THAN B-L1's ISOLATION LEAF, which showed a broken table cannot disable a
        // DIFFERENT engine kind. Here both vocabularies run on the SAME artifact, so isolation cannot
        // come from separate engines — it has to come from preparation being keyed per vocabulary.
        // That is the arrangement a second model on one engine puts at risk, and this is the leaf that
        // would notice if the engine were ever bound once and reused.
        resetVocabularyEngineCachesForTests()
        const dir = stageAssets("shared-engine")
        writeFileSync(path.join(dir, DEEPSEEK_V4_PRO_COMPACT_ARTIFACT.file), Buffer.alloc(64))
        const assetDirectory = pathToFileURL(`${dir}${path.sep}`)
        assert.throws(
            () => loadDeepseekV4ProCompactCounterSync({ assetDirectory }),
            /integrity mismatch/,
            "a corrupt DeepSeek table must be refused at the digest gate",
        )
        // Gemma still counts, from the SAME staged directory and the SAME engine binary.
        const gemma = loadGemma4E4bItCompactCounterSync({ assetDirectory })
        assert.ok(gemma.count("the quick brown fox") > 0)
    })

    it("is registered once in the default registry, with its loaders and algorithm revision", () => {
        // Registration only. Which routes count with this profile is asserted with the model
        // registrations (cp058-bl6-hosted-parity-promotion, cp058-route-first-registry).
        const registered = DEFAULT_PROFILE_REGISTRATIONS.filter(
            (entry) => entry.descriptor.profileId === DEEPSEEK_V4_PRO_COMPACT_DESCRIPTOR.profileId,
        )
        assert.equal(registered.length, 1, "exactly one registration for this profile")
        assert.equal(typeof registered[0]!.load, "function")
        assert.equal(typeof registered[0]!.loadSync, "function")
        assert.equal(
            registered[0]!.descriptor.algorithmRevision,
            "deepseek-v4-pro-bpec-hf-bpe-bytelevel-r1",
        )
    })
})
