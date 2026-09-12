import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    encode as encodeO200k,
    EndOfPrompt,
    EndOfText,
    FimMiddle,
    FimPrefix,
    FimSuffix,
    ImEnd,
    ImSep,
    ImStart,
} from "gpt-tokenizer/encoding/o200k_base"
import { encode as encodeCl100k } from "gpt-tokenizer/encoding/cl100k_base"
import {
    countO200kBodyLiteral,
    loadO200kBodyCounter,
    loadO200kBodyCounterSync,
    O200K_BODY_COUNTER_DEPENDENCY,
    O200K_BODY_COUNTER_DESCRIPTOR,
} from "../lib/accounting/o200k-body-counter.js"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"

/**
 * CP-ctx-058 A3 / T3 — o200k conformance against the reference token IDs that ship INSIDE the pinned
 * dependency, plus the literal-marker policy that is the whole reason this primitive exists.
 *
 * THIS FILE IS THE PROFILE'S `evidenceRef`. The Claude profiles point at external result JSONs in the
 * project evidence home; o200k's reference corpus ships with `gpt-tokenizer@3.4.0` itself, so the
 * qualifying evidence is this suite, which re-derives it on every `npm test` rather than snapshotting
 * it once. That is a deliberate deviation from the CP's convention and a stronger one: an external
 * snapshot can go stale against the installed tree, while this cannot.
 *
 * WHAT IT ESTABLISHES: that our literal-text primitive reproduces the reference encoding exactly, and
 * that token-looking strings in a body are counted as the text they are. WHAT IT DOES NOT: any GPT
 * model's exact SERVER encoding. That is the open cell L7's walkthrough closes, and it is why these
 * routes admit as `class-proxy` rather than `exact`.
 */

const REQUIRE = createRequire(import.meta.url)
const DEPENDENCY_ROOT = dirname(REQUIRE.resolve("gpt-tokenizer/package.json"))
const TEST_PLANS_PATH = join(DEPENDENCY_ROOT, "data", "TestPlans.txt")
const TEST_PLANS_TEXT = readFileSync(TEST_PLANS_PATH, "utf8")
const SOURCE_PATH = fileURLToPath(
    new URL("../lib/accounting/o200k-body-counter.ts", import.meta.url),
)

/** Every o200k special-token string, taken FROM THE LIBRARY rather than hand-copied. */
const SPECIAL_MARKERS: readonly string[] = Object.freeze([
    EndOfText,
    FimPrefix,
    FimMiddle,
    FimSuffix,
    ImStart,
    ImEnd,
    ImSep,
    EndOfPrompt,
])

interface ReferencePlan {
    readonly sample: string
    readonly encoded: readonly number[]
}

/**
 * Parse the `o200k_base` plans, in the same block form the dependency's own test uses:
 * `EncodingName:` / `Sample:` / `Encoded:` separated by a blank line.
 */
function parsePlans(text: string, encodingName: string): ReferencePlan[] {
    const plans: ReferencePlan[] = []
    for (const block of text.split("\n\n")) {
        const [nameLine, sampleLine, encodedLine] = block.split("\n")
        if (!nameLine || !sampleLine || !encodedLine) continue
        if (nameLine.split(": ")[1] !== encodingName) continue
        plans.push({
            sample: sampleLine.split(": ").slice(1).join(": "),
            encoded: JSON.parse(encodedLine.split(": ")[1] ?? "[]") as number[],
        })
    }
    return plans
}

const PLANS = parsePlans(TEST_PLANS_TEXT, "o200k_base")

/**
 * THE PREMISE GATE — every comparison in this file runs through it first.
 *
 * ⚠ WHY IT IS A GATE RATHER THAN A SIBLING TEST. It was a sibling: an independent `it(...)` pinning
 * the corpus digest, with the conformance tests beside it. The audit replaced one reference sample
 * and its expected IDs *consistently*: the digest test failed, and both conformance tests still RAN
 * AND PASSED — they compared the primitive against the tampered expectations and agreed. The suite
 * exited non-zero, so the run was not silent, but the conformance CLAIM was false while reading as
 * established. A premise asserted beside a comparison does not gate it; only a premise asserted
 * before it does.
 *
 * Two premises, because the conformance claim rests on both: the corpus supplies the expectations,
 * and the vocabulary supplies the rule being compared against them.
 */
function requireCorpusPremise(): void {
    const bytes = readFileSync(TEST_PLANS_PATH)
    assert.equal(bytes.byteLength, 84_520, "corpus premise: reference plan byte count")
    assert.equal(
        createHash("sha256").update(bytes).digest("hex"),
        "d0a7902a3b2ef9ad950044663c21426323a2c860df72c9c0e73c0c03a68e7169",
        "corpus premise: reference plan digest — expectations below are derived from these bytes",
    )
    assert.equal(PLANS.length, 57, "corpus premise: the o200k_base plan population")
}

function requireVocabularyPremise(): void {
    const vocabulary = readFileSync(
        join(DEPENDENCY_ROOT, O200K_BODY_COUNTER_DEPENDENCY.vocabularyFile),
    )
    assert.equal(
        vocabulary.byteLength,
        O200K_BODY_COUNTER_DEPENDENCY.vocabularyBytes,
        "vocabulary premise: byte count",
    )
    assert.equal(
        createHash("sha256").update(vocabulary).digest("hex"),
        O200K_BODY_COUNTER_DEPENDENCY.vocabularySha256,
        "vocabulary premise: digest — the counting rule these comparisons are about",
    )
}

describe("CP-ctx-058 T3 — the reference corpus's own premises", () => {
    it("pins the corpus bytes this suite's expectations are derived from", () => {
        // The corpus is the FIXTURE. Asserting its digest here rather than in the build copier puts
        // the pin where the dependency on it actually lives: a drifted corpus would silently change
        // every expectation below, and that must fail as a premise rather than as a conformance error.
        const bytes = readFileSync(TEST_PLANS_PATH)
        assert.equal(bytes.byteLength, 84_520)
        assert.equal(
            createHash("sha256").update(bytes).digest("hex"),
            "d0a7902a3b2ef9ad950044663c21426323a2c860df72c9c0e73c0c03a68e7169",
        )
    })

    it("carries exactly 57 o200k_base plans, at the cited rows", () => {
        assert.equal(PLANS.length, 57)
        assert.ok(
            PLANS.every((plan) => plan.encoded.length > 0),
            "a plan with no expected token ids would make its conformance assertion vacuous",
        )

        // CP §2.5 cites rows 1025–1251; the `EncodingName:` lines of that block open at 1025 and the
        // last begins at 1249, its `Encoded:` line closing the file's final block at 1251.
        const lines = TEST_PLANS_TEXT.split("\n")
        const rows = lines
            .map((line, index) => (line === "EncodingName: o200k_base" ? index + 1 : 0))
            .filter((row) => row > 0)
        assert.equal(rows.length, 57)
        assert.equal(rows[0], 1025)
        assert.equal(rows.at(-1), 1249)
    })

    it("contains no special-token marker in any sample — which is what licenses literal mode here", () => {
        // THE BRIDGE PREMISE, and without it this suite proves nothing about our primitive. The
        // reference IDs were generated with the library's DEFAULT mode, which throws on a special
        // marker; our primitive uses literal mode, which encodes one as ordinary text. The two modes
        // agree for exactly the inputs that contain no marker — so the corpus having none is what
        // makes "reproduces the reference" a claim about our rule rather than a coincidence.
        for (const plan of PLANS) {
            for (const marker of SPECIAL_MARKERS) {
                assert.ok(
                    !plan.sample.includes(marker),
                    `sample ${JSON.stringify(plan.sample)} contains ${marker}`,
                )
            }
        }
    })

    it("population assertion discriminates: a truncated corpus does not parse as 57", () => {
        // The positive control for the parser itself. Without it, a parser that silently matched
        // nothing would satisfy every "every plan …" assertion above by vacuity.
        const truncated = parsePlans(TEST_PLANS_TEXT.split("\n\n").slice(0, -20).join("\n\n"), "o200k_base")
        assert.ok(truncated.length < PLANS.length)
        assert.equal(parsePlans(TEST_PLANS_TEXT, "no_such_encoding").length, 0)
    })
})

describe("CP-ctx-058 T3 — o200k conformance", () => {
    it("reproduces every reference token sequence in literal mode", () => {
        requireCorpusPremise()
        requireVocabularyPremise()
        for (const plan of PLANS) {
            assert.deepEqual(
                encodeO200k(plan.sample, { disallowedSpecial: new Set() }),
                plan.encoded,
                `token ids diverge for ${JSON.stringify(plan.sample)}`,
            )
        }
    })

    it("counts every reference plan exactly, through the shipped primitive", () => {
        requireCorpusPremise()
        requireVocabularyPremise()
        for (const plan of PLANS) {
            assert.equal(
                countO200kBodyLiteral(plan.sample),
                plan.encoded.length,
                `count diverges for ${JSON.stringify(plan.sample)}`,
            )
        }
        // One aggregate pin, so a broad regression that keeps per-row shapes plausible still fails.
        assert.equal(
            PLANS.reduce((total, plan) => total + countO200kBodyLiteral(plan.sample), 0),
            PLANS.reduce((total, plan) => total + plan.encoded.length, 0),
        )
    })

    it("WRONG-ENCODING CONTROL: cl100k_base disagrees with the o200k reference", () => {
        requireCorpusPremise()
        // Proves the conformance assertions above discriminate an ENCODING, not merely that some
        // tokenizer ran. Positive control first: cl100k is a working encoder, not a broken import.
        assert.equal(encodeCl100k("hello world", { disallowedSpecial: new Set() }).length, 2)
        const divergent = PLANS.filter(
            (plan) =>
                encodeCl100k(plan.sample, { disallowedSpecial: new Set() }).length !==
                plan.encoded.length,
        )
        assert.ok(
            divergent.length > 0,
            "cl100k must disagree somewhere, or this control establishes nothing",
        )
    })
})

describe("CP-ctx-058 A3 — the literal-text policy", () => {
    it("counts every special-token marker as ORDINARY TEXT, not as one structural token", () => {
        // Gated too: the exact pins below are counts under the QUALIFIED vocabulary.
        requireVocabularyPremise()
        for (const marker of SPECIAL_MARKERS) {
            const literal = countO200kBodyLiteral(marker)
            assert.ok(
                literal > 1,
                `${marker} counted as ${literal} — a marker collapsed to one id is the undercount this policy exists to prevent`,
            )
        }
        // Measured exact pins for five of the eight, so a change of rule is caught by value and not
        // only by the shape assertion above.
        assert.equal(countO200kBodyLiteral(EndOfText), 7)
        assert.equal(countO200kBodyLiteral(ImStart), 6)
        assert.equal(countO200kBodyLiteral(ImEnd), 6)
        assert.equal(countO200kBodyLiteral(EndOfPrompt), 7)
        assert.equal(countO200kBodyLiteral(FimPrefix), 6)
        assert.deepEqual(
            encodeO200k(EndOfText, { disallowedSpecial: new Set() }),
            [27, 91, 419, 1440, 919, 91, 29],
        )
    })

    it("CONFUSABLE NEGATIVE: the allowedSpecial mode counts differently, and is the mode never used", () => {
        // The discriminating control. `allowedSpecial` is a single option away from what this
        // primitive does, and it is exactly wrong: it treats body text as frame structure. If literal
        // and structural modes ever agreed, every assertion above would pass while the policy was
        // inverted.
        requireVocabularyPremise()
        for (const marker of SPECIAL_MARKERS) {
            const structural = encodeO200k(marker, { allowedSpecial: new Set(["all"]) })
            assert.equal(structural.length, 1, `${marker} must be ONE id in structural mode`)
            assert.notEqual(
                countO200kBodyLiteral(marker),
                structural.length,
                `${marker} counts identically in both modes — the control cannot discriminate`,
            )
        }
    })

    it("the library DEFAULT mode throws on a marker — the hazard the byte fallback masks", () => {
        // Why `countO200k`'s blanket catch in `token-utils.ts` returns a BYTE count under an `o200k`
        // label: the default mode raises on any marker, and a catch turns that into a mislabelled
        // number. EP-C leaves that helper to L5; this records the mechanism it must fix.
        for (const marker of SPECIAL_MARKERS) {
            assert.throws(() => encodeO200k(marker))
        }
    })
})

describe("CP-ctx-058 A3 — the counter facade and its pinned dependency", () => {
    it("carries the immutable descriptor triple, on both load paths", async () => {
        const expected = {
            profileId: "o200kBaseLiteral",
            algorithmRevision: "o200k-base-literal-v1",
            assetId:
                "package-sha256:27f8d3ae0c855d4cd365fb0ec662aa8dc3c585095c88fefed79377336326730e",
        }
        assert.deepEqual({ ...O200K_BODY_COUNTER_DESCRIPTOR }, expected)
        for (const counter of [loadO200kBodyCounterSync(), await loadO200kBodyCounter()]) {
            assert.equal(counter.profileId, expected.profileId)
            assert.equal(counter.algorithmRevision, expected.algorithmRevision)
            assert.equal(counter.assetId, expected.assetId)
            assert.ok(Object.isFrozen(counter))
        }
    })

    it("preserves the incumbent batch convention exactly", () => {
        const counter = loadO200kBodyCounterSync()
        assert.equal(counter.countBatch([]), 0)
        assert.equal(counter.count(""), 0)
        // `countBatch = count(texts.join(" "))` — preserved verbatim per A3, so a batch is ONE count
        // of the joined text rather than a sum of independent counts.
        const texts = ["hello", "world", "a a"]
        assert.equal(counter.countBatch(texts), counter.count(texts.join(" ")))
        assert.equal(counter.count("hello world"), 2)
    })

    it("mints its dependency id from the VOCABULARY module, verified against the installed tree", () => {
        // The one place the 2.2 MB vocabulary is hashed. Its digest is what `assetId` is minted from,
        // so this is what makes "a changed vocabulary mints a new dependency id" a checked property
        // rather than a documented intention.
        const vocabulary = readFileSync(
            join(DEPENDENCY_ROOT, O200K_BODY_COUNTER_DEPENDENCY.vocabularyFile),
        )
        assert.equal(vocabulary.byteLength, O200K_BODY_COUNTER_DEPENDENCY.vocabularyBytes)
        const digest = createHash("sha256").update(vocabulary).digest("hex")
        assert.equal(digest, O200K_BODY_COUNTER_DEPENDENCY.vocabularySha256)
        assert.equal(O200K_BODY_COUNTER_DESCRIPTOR.assetId, `package-sha256:${digest}`)
        assert.equal(O200K_BODY_COUNTER_DEPENDENCY.packageVersion, "3.4.0")
        assert.equal(O200K_BODY_COUNTER_DEPENDENCY.entry, "gpt-tokenizer/encoding/o200k_base")
    })
})

describe("CP-ctx-058 §5.4 — a count error propagates", () => {
    it("the facade does not swallow a primitive's error", () => {
        // The BEHAVIOURAL half: a throwing primitive reaches the caller, so a management operation
        // valued through this facade is refused rather than valued with a number from another rule.
        const counter = createOrdinaryBodyCounter(O200K_BODY_COUNTER_DESCRIPTOR, () => {
            throw new Error("encode failed")
        })
        assert.throws(() => counter.count("x"), /encode failed/)
        assert.throws(() => counter.countBatch(["x"]), /encode failed/)
    })

    it("TEXT GUARD: the counting path contains no catch and no byte fallback", () => {
        // Deliberately a source assertion, and the limit is stated rather than hidden: no input
        // reliably makes the LITERAL-mode encoder throw — literal mode is precisely what removes the
        // marker exception — so there is no behavioural probe that a catch-and-byte here would fail.
        // This guard is what kills that mutation; it is not a substitute for one.
        const source = readFileSync(SOURCE_PATH, "utf8")
        const primitive = /function countO200kLiteral\([\s\S]*?\n}/.exec(source)
        assert.ok(primitive, "guard premise: countO200kLiteral must be findable in source")
        assert.ok(!/catch/.test(primitive[0]), "the counting primitive must not catch encode errors")

        // THE SELECTOR IS PART OF THE INSTRUMENT. The first form of this guard scanned the whole file
        // and failed — on this module's own DOCBLOCK, which names `Buffer.byteLength` while explaining
        // the hazard EP-C leaves to L5. A guard matching the prose that describes a defect, rather than
        // the code that would commit it, is the recurring shape SAMS `context-management:1048`
        // technique 10 records. So strip comments, and put a positive control on the STRIPPED OUTPUT:
        // a stripper that removed everything would otherwise make the assertion below vacuous.
        const code = source
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/(^|[^:])\/\/.*$/gm, "$1")
        assert.ok(
            code.includes("function countO200kLiteral") && code.includes("encodeO200k(text"),
            "guard premise: comment stripping must retain the counting code it inspects",
        )
        // SCOPED TO THE COUNTING PATH, and narrowed a SECOND time. The first form scanned the whole
        // file and matched this module's own docblock; this form additionally had to stop matching
        // `verifyVocabularyIntegrity`, which legitimately reads `bytes.byteLength` to compare the
        // vocabulary's size. Both times the SELECTOR was the defect, not the claim — a guard that
        // fires on a legitimate use teaches the next author to delete it.
        assert.ok(
            !/byteLength/.test(primitive[0]),
            "the counting primitive must not fall back to a byte count (CP §5.4)",
        )
        // And the precise substitute form, file-wide: `Buffer.byteLength(text, …)` is what a
        // catch-and-byte mutation inserts, and what `token-utils.ts` returns under an `o200k` label.
        // Narrow enough to permit reading a file's size, exact enough to catch the mislabelling.
        assert.ok(
            !/Buffer\.byteLength/.test(code),
            "a byte count must never be returned under an o200k label (CP §5.4)",
        )
        // The prose the stripper removed is genuinely where the phrase lives — which is what makes
        // the whole-file form a false positive rather than a missed defect.
        assert.ok(/Buffer\.byteLength/.test(source))
    })
})
