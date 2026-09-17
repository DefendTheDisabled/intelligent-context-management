import type { OrdinaryBodyCounter } from "./ordinary-body-counter.js"
import { qualifiedProfileDescriptor, qualifiedVocabularyProfile } from "./qualified-inventory.js"
import {
    loadVocabularyCounter,
    toWellFormed,
    tokenizerSchemaError,
    type VerifiedVocabulary,
    type VocabularyAssetLoadOptions,
} from "./vocabulary-asset-engine.js"

/**
 * CP-ctx-058 L8a — the Kimi K3 ordinary body counter: literal raw text over the vendored
 * `tiktoken.model` BPE ranks, executed by `tiktoken@1.0.22`'s `tiktoken/lite` WASM subpath.
 *
 * WHY THE RULE LIVES IN THIS FILE AND NOT IN A DATA FILE. Kimi's vocabulary asset carries
 * `dataFiles: []` deliberately (plan §7.62 deviation 1): the official pre-tokenization pattern and
 * the 256-entry special map come from the pinned `tokenization_kimi.py`, which ICM does not ship,
 * and pinning `tokenizer_config.json` would declare a file nothing reads. So the adapter is the home
 * of the rule's other half — and it is accountable to the identity closure through the asset's
 * `ruleId`, which `vocabulary-asset-engine.ts` checks before any byte is read. Change the pattern or
 * the map without moving `ruleId` and the binding check refuses; move `ruleId` and `assetId`
 * re-mints, which re-keys the dependency and drops any persisted epoch.
 *
 * THE OUTER SEQUENCE reproduces the official `_encode_text_piece` exactly (B1 §5.1, design Rev 2 §8):
 *
 *   toWellFormed(text)            // ECMAScript ToWellFormed; lone surrogates → U+FFFD
 *     → Array.from(...)           // CODE POINTS, never UTF-16 code units
 *     → 400,000-code-point outer chunks
 *     → homogeneous runs by PYTHON str.isspace(), capped at 25,000
 *     → encode(piece, [], [])     // both special collections EMPTY
 *
 * ⚠ `str.isspace()` IS AN EXPLICIT CODE-POINT SET, NOT JS `\s`, and the two differ in BOTH
 * directions: Python includes U+001C–U+001F and U+0085, which `\s` does not match, while `\s`
 * includes U+FEFF, which Python's `isspace()` rejects. Using `\s` would move chunk seams and
 * therefore counts — silently, and only on inputs long enough to be chunked.
 */

const PROFILE_ID = "kimiK3Literal"

/**
 * The counting rule this adapter implements, matched against the vocabulary asset's own `ruleId`.
 * Named separately from the profile's `algorithmRevision` on purpose: the revision is per-profile,
 * the rule is the shared implementation, and only the latter is inside the identity closure.
 */
export const KIMI_K3_RULE_ID = "kimi-tiktoken-literal-r1"

/**
 * The official eight-alternative pre-tokenization pattern, verbatim from the pinned
 * `tokenization_kimi.py` (`moonshotai/Kimi-K3@f831ab66…`).
 *
 * ⚠ IT IS A STRING, AND IT MUST NEVER BECOME A JavaScript `RegExp`. The character-class
 * intersections (`[…&&[^\p{Han}]]`) are Rust `fancy-regex`/Java syntax that the ECMAScript engine
 * does not accept: B1 measured `js-tiktoken@1.0.21` throwing on both runtimes before producing any
 * count (`Invalid property name in character class` on Node, `invalid property expression` on Bun).
 * Transliterating it would create a NEW tokenizer rule needing its own exhaustive proof, which is
 * why the WASM subpath was selected instead. The string is handed to the WASM constructor unparsed.
 */
export const KIMI_K3_PATTERN =
    "[\\p{Han}]+|" +
    "[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}&&[^\\p{Han}]]*" +
    "[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}&&[^\\p{Han}]]+(?i:'s|'t|'re|'ve|'m|'ll|'d)?|" +
    "[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}&&[^\\p{Han}]]+" +
    "[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}&&[^\\p{Han}]]*(?i:'s|'t|'re|'ve|'m|'ll|'d)?|" +
    "\\p{N}{1,3}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+"

/** The first special-token id; the official map occupies 256 CONTIGUOUS ids from here. */
export const KIMI_K3_SPECIAL_TOKEN_BASE_ID = 163_584
export const KIMI_K3_SPECIAL_TOKEN_COUNT = 256

/**
 * The 16 NAMED entries of the official special map, by id.
 *
 * The remaining 240 are `<|reserved_token_<id>|>` — each encodes its own id, so they are derived
 * rather than transcribed. That derivation was not assumed: it was checked to reproduce all 256 of
 * B1's pinned names and ids byte-for-byte, and the comparison was calibrated by perturbing one name
 * and confirming the check fired. Deriving them keeps 240 lines of near-identical pinned
 * boilerplate — and 240 chances to mistype a digit — out of this file.
 */
const KIMI_K3_NAMED_SPECIAL_TOKENS: ReadonlyMap<number, string> = new Map([
    [163_584, "[BOS]"],
    [163_585, "[EOS]"],
    [163_586, "<|end_of_msg|>"],
    [163_587, "<|open|>"],
    [163_588, "<|close|>"],
    [163_589, "<|sep|>"],
    [163_590, "[start_header_id]"],
    [163_591, "[end_header_id]"],
    [163_593, "[EOT]"],
    [163_602, "<|media_begin|>"],
    [163_603, "<|media_content|>"],
    [163_604, "<|media_end|>"],
    [163_605, "<|media_pad|>"],
    [163_649, "<osagent_mode>"],
    [163_838, "[UNK]"],
    [163_839, "[PAD]"],
])

/**
 * The official 256-entry special map, as the pinned reference the WASM constructor receives.
 *
 * ⚠ MEASURED, AND STATED RATHER THAN IMPLIED: this map is COUNT-INERT under the literal body call.
 * B1 ran the identical adapter with `specials = {}` and it conformed 210/210 on both runtimes, so
 * the empty allowed/disallowed sets — not the map's contents — are what make marker-looking text
 * ordinary. The map is retained because it is the official pinned reference and keeps the
 * constructor's inputs faithful to the upstream tokenizer; it is NOT a guard on the count, and a
 * mutation to its contents therefore kills nothing. Saying so here stops a later reader from
 * mistaking it for load-bearing and reasoning from a protection that does not exist.
 */
export function kimiK3SpecialTokens(): Record<string, number> {
    const map: Record<string, number> = {}
    for (let offset = 0; offset < KIMI_K3_SPECIAL_TOKEN_COUNT; offset += 1) {
        const id = KIMI_K3_SPECIAL_TOKEN_BASE_ID + offset
        map[KIMI_K3_NAMED_SPECIAL_TOKENS.get(id) ?? `<|reserved_token_${id}|>`] = id
    }
    return map
}

/** The official outer chunk, in CODE POINTS. */
export const KIMI_K3_OUTER_CHUNK_CODE_POINTS = 400_000
/** The official cap on one homogeneous whitespace / non-whitespace run, in CODE POINTS. */
export const KIMI_K3_MAX_RUN_CODE_POINTS = 25_000

/**
 * CPython `str.isspace()` for a single code point.
 *
 * Enumerated because the two candidate definitions genuinely disagree and the disagreement is
 * invisible on short inputs. Python's set is: U+0009–U+000D, U+001C–U+0020, U+0085, U+00A0,
 * U+1680, U+2000–U+200A, U+2028, U+2029, U+202F, U+205F, U+3000. JS `\s` omits U+001C–U+001F and
 * U+0085 and adds U+FEFF.
 */
export function pythonIsSpace(codePoint: number): boolean {
    return (
        (codePoint >= 0x09 && codePoint <= 0x0d) ||
        (codePoint >= 0x1c && codePoint <= 0x20) ||
        codePoint === 0x85 ||
        codePoint === 0xa0 ||
        codePoint === 0x1680 ||
        (codePoint >= 0x2000 && codePoint <= 0x200a) ||
        codePoint === 0x2028 ||
        codePoint === 0x2029 ||
        codePoint === 0x202f ||
        codePoint === 0x205f ||
        codePoint === 0x3000
    )
}

/**
 * The official run splitter: break a chunk wherever whitespace/non-whitespace homogeneity flips,
 * and additionally whenever one homogeneous run exceeds `maxRun`.
 *
 * Reproduced from the pinned `_encode_text_piece`, including its quirk that a homogeneity FLIP
 * resets the run length without cutting a piece — the cut happens only on the length cap. An empty
 * input yields one empty piece, so the encoder is still called once and an empty body counts 0
 * through the same path as any other.
 */
export function splitKimiRuns(
    codePoints: readonly string[],
    maxRun: number,
): readonly string[][] {
    if (codePoints.length === 0) return [[]]
    const pieces: string[][] = []
    let runLength = 0
    let runIsSpace = pythonIsSpace(codePoints[0]!.codePointAt(0)!)
    let start = 0
    for (let index = 0; index < codePoints.length; index += 1) {
        const nowSpace = pythonIsSpace(codePoints[index]!.codePointAt(0)!)
        if (runIsSpace !== nowSpace) {
            runLength = 1
            runIsSpace = nowSpace
        } else {
            runLength += 1
            if (runLength > maxRun) {
                pieces.push(codePoints.slice(start, index))
                start = index
                runLength = 1
            }
        }
    }
    pieces.push(codePoints.slice(start))
    return pieces
}

/** The `tiktoken/lite` surface this rule uses — narrowed from the loader module, not imported. */
interface TiktokenLike {
    encode(
        text: string,
        allowedSpecial?: "all" | string[],
        disallowedSpecial?: "all" | string[],
    ): { readonly length: number }
}

type TiktokenConstructor = new (
    ranks: string,
    specialTokens: Record<string, number>,
    pattern: string,
) => TiktokenLike

/**
 * Build the count primitive from verified bytes and the imported loader module.
 *
 * Exported so a test can drive the RULE without descriptor resolution — the same seam
 * `countO200kBodyLiteral` provides, and what makes the wrong-asset refusals assertable without a
 * production hook that would weaken the trust root.
 */
export function createKimiK3Primitive(input: VerifiedVocabulary): (text: string) => number {
    const exported = (input.loaderModule as { Tiktoken?: unknown }).Tiktoken
    if (typeof exported !== "function") {
        throw tokenizerSchemaError(
            PROFILE_ID,
            `${input.loaderAsset.packageName} exported no Tiktoken constructor from ${input.loaderAsset.entry}`,
        )
    }
    const ranks = new TextDecoder("utf-8", { fatal: true }).decode(input.primary)
    let encoder: TiktokenLike
    try {
        encoder = new (exported as TiktokenConstructor)(ranks, kimiK3SpecialTokens(), KIMI_K3_PATTERN)
    } catch (cause) {
        // Reached for real by the wrong-asset control: a Hugging-Face `tokenizer.json` is not a BPE
        // ranks table, so the constructor refuses BEFORE any count rather than counting by a rule
        // nobody qualified.
        throw tokenizerSchemaError(
            PROFILE_ID,
            `${input.loaderAsset.packageName} refused the vendored ranks for ${input.asset.assetId}; these bytes are not a tiktoken BPE ranks table`,
            cause,
        )
    }
    return (text: string): number => {
        const codePoints = Array.from(toWellFormed(text))
        let total = 0
        // EMPTY INPUT TAKES NO ITERATION, and that is a faithfulness choice rather than an
        // optimization. An earlier draft forced one iteration so an empty body still went through
        // the encoder; this reproduces the sequence B1 actually measured at 210/210, which skips the
        // loop entirely and returns 0. Where a measured-conforming reference exists, matching it
        // beats improving it — the "improvement" would have been a rule nobody qualified.
        for (let outer = 0; outer < codePoints.length; outer += KIMI_K3_OUTER_CHUNK_CODE_POINTS) {
            const chunk = codePoints.slice(outer, outer + KIMI_K3_OUTER_CHUNK_CODE_POINTS)
            for (const piece of splitKimiRuns(chunk, KIMI_K3_MAX_RUN_CODE_POINTS)) {
                // BOTH COLLECTIONS EMPTY — the whole point. `allowedSpecial: []` means no special is
                // recognized, so `[BOS]` in a message body counts as the 3 ordinary tokens it is
                // rather than collapsing to 1 structural id; `disallowedSpecial: []` means such text
                // does not raise. Passing `"all"` to either would be a different rule.
                total += encoder.encode(piece.join(""), [], []).length
            }
        }
        return total
    }
}

export const KIMI_K3_BODY_COUNTER_DESCRIPTOR = qualifiedProfileDescriptor(PROFILE_ID)

/** The pinned vocabulary this profile counts through, for diagnostics and the packaging gate. */
export const KIMI_K3_BODY_COUNTER_VOCABULARY = Object.freeze({
    assetId: qualifiedVocabularyProfile(PROFILE_ID).assetId,
    ruleId: KIMI_K3_RULE_ID,
})

/**
 * L8a's preparation path. No synchronous counterpart, deliberately — see
 * `loadVocabularyCounter`'s note: a synchronous consumer reaching an unprepared Kimi dependency
 * receives `engine-not-prepared` and a truthful declared fallback.
 */
export function loadKimiK3BodyCounter(
    options: VocabularyAssetLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    return loadVocabularyCounter(PROFILE_ID, options, {
        ruleId: KIMI_K3_RULE_ID,
        build: createKimiK3Primitive,
    })
}
