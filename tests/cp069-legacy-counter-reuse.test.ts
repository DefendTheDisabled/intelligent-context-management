/**
 * CP-ctx-069 — THE LEGACY CLAUDE-2 COUNTER REUSES ONE TOKENIZER.
 *
 * `countLegacyBody` used to call the library's `countTokens`, which builds a new tokenizer from a
 * ~696 KB rank table on every call (~27 ms, whatever the text), encodes once and frees it. It now
 * builds one instance from the library's own `getTokenizer()` on the first non-empty count and
 * reuses it. Two properties carry the change, and each has its own test:
 *
 *   T1 — EQUALITY. For every input the count equals the library's `countTokens`, imported here as
 *        the oracle. This is the correctness gate: equal counts are why the counter's descriptor and
 *        every persisted epoch naming it stay unchanged. A control proves the cases discriminate —
 *        dropping either encode argument (NFKC normalisation, or every special token allowed)
 *        changes the count on the case written for it — so a green T1 is not an artefact of cases
 *        that every encoder agrees on.
 *   T2 — REUSE. Many counts finish in a fraction of the time per-call construction needs. The
 *        bound sits more than an order of magnitude from each side of it (~0.12 ms per count
 *        reused, ~27 ms rebuilt); restoring the per-call `countTokens` makes T2 fail.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { countTokens, getTokenizer } from "@anthropic-ai/tokenizer"
import { countLegacyBody, LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"

const LIB = join(import.meta.dirname, "..", "lib")

/** Real, in-repository text with no provider or network: every source and prompt file under `lib/`. */
function libTexts(dir: string = LIB): { name: string; text: string }[] {
    const out: { name: string; text: string }[] = []
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        if (statSync(full).isDirectory()) out.push(...libTexts(full))
        else if (entry.endsWith(".ts") || entry.endsWith(".md")) {
            out.push({
                name: full.slice(LIB.length + 1).replace(/\\/g, "/"),
                text: readFileSync(full, "utf8"),
            })
        }
    }
    return out
}

const LONG_RUN = "The quick brown fox, 42 times; jumps over the lazy dog.\n"
    .repeat(3572)
    .slice(0, 200_000)

const JSON_BODY = JSON.stringify(
    {
        tool: "read",
        filePath: "C:\\ai-work\\DTD\\context-management\\lib\\hooks.ts",
        output: Array.from(
            { length: 40 },
            (_, i) => `${i + 1}: export const value${i} = { "k": [${i}, ${i * 2}] }`,
        ),
        nested: {
            unicode: "naïve café — “quoted” ‘text’",
            empty: "",
            nul: null,
            bool: true,
            num: -1.5e-7,
        },
    },
    null,
    2,
)

/** Library special tokens of the Claude-2 vocabulary (`claude.json`). `<|endoftext|>` is NOT one. */
const SPECIALS = ["<EOT>", "<META>", "<META_START>", "<META_END>", "<SOS>"]

const EDGE_CASES: ReadonlyArray<readonly [string, string]> = [
    ["empty", ""],
    ["single space", " "],
    ["mixed whitespace runs", "\t \n\n  \r\n\t   a  b   c    d \u00a0\u2003 \n"],
    ["special-looking text alone", "<|endoftext|>"],
    ["special-looking text inside text", "before <|endoftext|> after"],
    ...SPECIALS.map((special) => [`library special ${special} alone`, special] as const),
    ["library specials inside text", "text <SOS> more <META_START>meta<META_END> end <EOT>"],
    ["NFKC ligatures", "ﬁnance ﬂow ﬀ ﬃ"],
    ["NFKC full-width", "ＦＵＬＬ　ｗｉｄｔｈ　１２３！"],
    ["NFKC circled digits and compatibility forms", "①②③ ⑩ x² ½ ㎏ ℃ Ⅻ"],
    ["CJK", "日本語のテキストと中文文本，한국어 텍스트。"],
    ["emoji ZWJ sequences", "👨‍👩‍👧‍👦 family 🏳️‍🌈 flag 🧑🏽‍💻"],
    ["Unicode 16 character U+0897 alone", "\u0897"],
    ["Unicode 16 character U+0897 inside text", "a\u0897b"],
    ["lone surrogates", "\uD83D alone, abc\uDC00def"],
    ["200,000-character run", LONG_RUN],
    ["JSON body", JSON_BODY],
]

describe("CP-ctx-069 — the legacy Claude-2 counter reuses one tokenizer", () => {
    it("T1 — equals the library's countTokens on every edge class", () => {
        assert.equal(LONG_RUN.length, 200_000, "PREMISE: the long case is the length it claims")
        for (const [label, text] of EDGE_CASES) {
            assert.equal(
                countLegacyBody(text),
                countTokens(text),
                `${label}: reused count equals the library's`,
            )
        }
        assert.equal(countLegacyBody(""), 0, "the empty string is still 0")
    })

    it("T1 — equals the library's countTokens on every lib/ source and prompt file, singly and joined", () => {
        const texts = libTexts()
        // HARVEST CONTROL: a walk that finds nothing compares nothing and passes.
        assert.ok(texts.length > 100, `HARVEST CONTROL: found only ${texts.length} lib/ files`)
        assert.ok(
            texts.some((t) => t.name.endsWith(".md")),
            "HARVEST CONTROL: prompt files are included",
        )
        let compared = 0
        for (const { name, text } of texts) {
            assert.equal(
                countLegacyBody(text),
                countTokens(text),
                `${name}: reused count equals the library's`,
            )
            compared += text.length
        }
        assert.ok(compared > 1_000_000, `PREMISE: compared ${compared} characters`)
        // The ordinary batch path counts one space-joined string (`createOrdinaryBodyCounter`).
        const batch = texts.slice(0, 40).map((t) => t.text)
        assert.equal(
            LEGACY_BODY_COUNTER.countBatch(batch),
            countTokens(batch.join(" ")),
            "joined batch equals the library's",
        )
        assert.equal(
            LEGACY_BODY_COUNTER.count(texts[0].text),
            countTokens(texts[0].text),
            "the registered counter uses the primitive",
        )
    })

    it("T1 CONTROL — the cases discriminate both encode arguments", () => {
        // A second, local instance: the same construction the primitive uses, freed here.
        const tokenizer = getTokenizer()
        try {
            const nfkc = "ﬁnance ﬂow ＦＵＬＬ　ｗｉｄｔｈ１２３ ①②③"
            assert.notEqual(
                tokenizer.encode(nfkc, "all").length,
                countTokens(nfkc),
                "dropping NFKC normalisation changes the count, so T1's NFKC cases would catch it",
            )
            for (const special of SPECIALS) {
                assert.notEqual(
                    tokenizer.encode_ordinary(special.normalize("NFKC")).length,
                    countTokens(special),
                    `encoding ${special} without special tokens changes the count, so T1 would catch it`,
                )
            }
            // And the positive half: with both arguments the local instance agrees, on the same text.
            assert.equal(tokenizer.encode(nfkc.normalize("NFKC"), "all").length, countTokens(nfkc))
        } finally {
            tokenizer.free()
        }
    })

    it("T2 — 1,000 short distinct counts finish far inside per-call construction time", () => {
        countLegacyBody("warm the instance before timing")
        const texts = Array.from(
            { length: 1000 },
            (_, i) => `short distinct body ${i}: value=${i * 7919} done.`,
        )
        const started = performance.now()
        let total = 0
        for (const text of texts) total += countLegacyBody(text)
        const elapsedMs = performance.now() - started
        assert.ok(total > 0, "PREMISE: the loop counted something")
        // Reused: ~0.12 ms per count (~0.12 s). Rebuilt per call: ~27 ms per count (~27 s).
        assert.ok(
            elapsedMs < 3000,
            `1,000 legacy counts took ${elapsedMs.toFixed(0)} ms; per-call construction is back`,
        )
    })
})
