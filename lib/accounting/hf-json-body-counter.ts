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
 * CP-ctx-058 L8a — literal raw-text counting for the three vendored Hugging-Face `tokenizer.json`
 * profiles (GLM-5.3, DeepSeek V4 Pro, Gemma-4 E4B), executed by `@huggingface/tokenizers@0.2.0`.
 *
 * ONE BACKEND MODULE, THREE DEPENDENCIES. The three profiles share this rule and this loader, and
 * each is its OWN dependency because the dependency key is the vocabulary's `assetId`. That is not
 * bookkeeping: it is what makes a corrupt GLM vocabulary disable exactly GLM while DeepSeek and
 * Gemma keep counting. Sharing one dependency across the three — the shape the Claude facades
 * legitimately use, because they share one artifact — would make any one corrupt asset disable all
 * three.
 *
 * THE LITERAL POLICY, and why `add_special_tokens: false` alone is NOT it (B1 §5.2). The package
 * installs every SERIALIZED ADDED TOKEN into an input splitter, so `add_special_tokens: false`
 * suppresses post-processor additions while leaving added-token MATCHING inside the body active.
 * GLM ships 18 and DeepSeek 53 added tokens labelled `special: false` — `<think>`, `<tool_call>`,
 * `/nothink`, `<|User|>`, `<|EOT|>` — which are ordinary strings an agent quotes in a message body.
 * Left installed, each would collapse to one id instead of counting as the text it is. So
 * `added_tokens` is CLEARED before construction, and that is the rule's defining act.
 *
 * WHY THE PINNED PIPELINE IS PREVALIDATED. Constructor acceptance is not fail-closed: B1 §5.2
 * measured that this package WARNS rather than throws on some unknown pattern types. The table
 * below therefore states what this shared rule has actually been qualified for, so admitting a
 * FOURTH vocabulary under `hf-json-literal-r1` requires declaring its pipeline rather than
 * inheriting a qualification from the rule's name. That is the reachable case — the three shipped
 * assets are digest-pinned, so their own pipelines cannot drift without an `asset-integrity`
 * refusal first, which is an earlier and stronger gate than this one.
 */

export const HF_JSON_RULE_ID = "hf-json-literal-r1"

/**
 * What one profile's pinned `tokenizer.json` must declare.
 *
 * Operator lists are in DOCUMENT ORDER and are MULTISETS, not sets — DeepSeek's pre-tokenizer
 * carries three distinct `Split` operators (digit, CJK range, Unicode regex), so a check keyed on
 * deduplicated names would not notice one going missing.
 */
interface PinnedPipeline {
    readonly version: string
    /** `null` means the component is absent, which is itself part of the pinned shape. */
    readonly normalizer: readonly string[] | null
    readonly preTokenizer: readonly string[]
    readonly model: readonly string[]
    readonly postProcessor: readonly string[] | null
    readonly decoder: readonly string[] | null
    /** The `pattern` object's discriminator keys — `Regex` or `String`. */
    readonly patternShapes: readonly string[]
    readonly addedTokens: number
    /** The BPE flags that change counts. `null` means the key is absent from the asset. */
    readonly bpe: {
        readonly ignoreMerges: boolean | null
        readonly byteFallback: boolean | null
        readonly fuseUnk: boolean | null
        readonly unkToken: string | null
    }
}

/**
 * The three qualified pipelines, MEASURED from the vendored assets rather than transcribed from
 * B1's rendered table — which omitted two of these values (DeepSeek declares no `ignore_merges` at
 * all; Gemma's is `false`). Authoring by measurement is why the wrong-asset control below, not the
 * authoring method, is what establishes that the checker discriminates.
 */
const PINNED_PIPELINES: Readonly<Record<string, PinnedPipeline>> = Object.freeze({
    glm53Literal: Object.freeze({
        version: "1.0",
        normalizer: null,
        preTokenizer: Object.freeze(["Sequence", "Split", "ByteLevel"]),
        model: Object.freeze(["BPE"]),
        postProcessor: Object.freeze(["ByteLevel"]),
        decoder: Object.freeze(["ByteLevel"]),
        patternShapes: Object.freeze(["Regex"]),
        addedTokens: 36,
        bpe: Object.freeze({
            ignoreMerges: true,
            byteFallback: false,
            fuseUnk: false,
            unkToken: null,
        }),
    }),
    deepseekV4ProLiteral: Object.freeze({
        version: "1.0",
        normalizer: Object.freeze(["Sequence"]),
        preTokenizer: Object.freeze(["Sequence", "Split", "Split", "Split", "ByteLevel"]),
        model: Object.freeze(["BPE"]),
        postProcessor: Object.freeze(["ByteLevel"]),
        decoder: Object.freeze(["ByteLevel"]),
        patternShapes: Object.freeze(["Regex"]),
        addedTokens: 1283,
        bpe: Object.freeze({
            ignoreMerges: null,
            byteFallback: false,
            fuseUnk: false,
            unkToken: null,
        }),
    }),
    gemma4E4bItLiteral: Object.freeze({
        version: "1.0",
        normalizer: Object.freeze(["Replace"]),
        preTokenizer: Object.freeze(["Split"]),
        model: Object.freeze(["BPE"]),
        postProcessor: Object.freeze(["TemplateProcessing"]),
        decoder: Object.freeze(["Sequence", "Replace", "ByteFallback", "Fuse"]),
        patternShapes: Object.freeze(["String"]),
        addedTokens: 24,
        bpe: Object.freeze({
            ignoreMerges: false,
            byteFallback: true,
            fuseUnk: true,
            unkToken: "<unk>",
        }),
    }),
})

export const HF_JSON_PROFILE_IDS: readonly string[] = Object.freeze(Object.keys(PINNED_PIPELINES))

/** assetId -> profileId, so the builder names the profile whose pipeline it must validate. */
const qualifiedProfilesByAsset: ReadonlyMap<string, string> = new Map(
    HF_JSON_PROFILE_IDS.map((profileId) => [
        qualifiedVocabularyProfile(profileId).assetId,
        profileId,
    ]),
)

/**
 * Keys never descended into while inventorying operators.
 *
 * `vocab` and `merges` hold up to 514,906 entries, so walking them would turn a validation into a
 * multi-second scan; `added_tokens` is inventoried by COUNT, separately, because its contents are
 * about to be cleared and walking them would mix the two claims.
 */
const UNWALKED_KEYS: ReadonlySet<string> = new Set(["vocab", "merges", "added_tokens"])

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
    return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Every `type` discriminator in a component subtree, in document order. */
function operatorTypes(node: unknown, found: string[] = []): string[] {
    if (Array.isArray(node)) {
        for (const entry of node) operatorTypes(entry, found)
        return found
    }
    if (!isRecord(node)) return found
    if (typeof node.type === "string") found.push(node.type)
    for (const [key, value] of Object.entries(node)) {
        if (!UNWALKED_KEYS.has(key)) operatorTypes(value, found)
    }
    return found
}

/** Every `pattern` discriminator key in a component subtree. */
function patternShapes(node: unknown, found: Set<string> = new Set()): Set<string> {
    if (Array.isArray(node)) {
        for (const entry of node) patternShapes(entry, found)
        return found
    }
    if (!isRecord(node)) return found
    for (const [key, value] of Object.entries(node)) {
        if (key === "pattern" && isRecord(value)) for (const shape of Object.keys(value)) found.add(shape)
        if (!UNWALKED_KEYS.has(key)) patternShapes(value, found)
    }
    return found
}

function componentTypes(tokenizer: JsonRecord, key: string): readonly string[] | null {
    const component = tokenizer[key]
    return component === null || component === undefined ? null : operatorTypes(component)
}

function describeList(value: readonly string[] | null): string {
    return value === null ? "absent" : `[${value.join(", ")}]`
}

/**
 * Refuse a vocabulary whose pipeline is not the one this rule was qualified for.
 *
 * Exported so the wrong-asset control can drive it directly: feeding Gemma's parsed JSON against
 * GLM's expectation must be REFUSED rather than counted, and that is the assertion establishing
 * this function discriminates — independently of the fact that the table was authored by measuring
 * the very assets it describes.
 *
 * Each refusal NAMES THE FIELD that disagreed, so a negative case cannot pass for coverage while
 * actually failing at some earlier, unrelated gate.
 */
export function assertPinnedPipeline(profileId: string, parsedTokenizer: unknown): void {
    const expected = PINNED_PIPELINES[profileId]
    if (expected === undefined) {
        throw tokenizerSchemaError(
            profileId,
            `${profileId} declares no qualified Hugging-Face pipeline; a vocabulary counted by ${HF_JSON_RULE_ID} must state the pipeline it was qualified for`,
        )
    }
    if (!isRecord(parsedTokenizer)) {
        throw tokenizerSchemaError(profileId, `${profileId}'s vocabulary is not a JSON object`)
    }
    const mismatch = (field: string, actual: string, want: string): never => {
        throw tokenizerSchemaError(
            profileId,
            `${profileId}'s vocabulary declares ${field} ${actual}, but ${HF_JSON_RULE_ID} is qualified for ${want}`,
        )
    }
    if (parsedTokenizer.version !== expected.version) {
        mismatch("version", JSON.stringify(parsedTokenizer.version), JSON.stringify(expected.version))
    }
    for (const [field, key] of [
        ["normalizer", "normalizer"],
        ["pre-tokenizer", "pre_tokenizer"],
        ["model", "model"],
        ["post-processor", "post_processor"],
        ["decoder", "decoder"],
    ] as const) {
        const actual = componentTypes(parsedTokenizer, key)
        const want =
            key === "normalizer"
                ? expected.normalizer
                : key === "pre_tokenizer"
                  ? expected.preTokenizer
                  : key === "model"
                    ? expected.model
                    : key === "post_processor"
                      ? expected.postProcessor
                      : expected.decoder
        // Ordered comparison, not set membership: three `Split` operators must stay three.
        if (
            (actual === null) !== (want === null) ||
            (actual !== null && want !== null && actual.join("\u0000") !== want.join("\u0000"))
        ) {
            mismatch(`${field} operators`, describeList(actual), describeList(want))
        }
    }
    const shapes = [
        ...patternShapes(parsedTokenizer.normalizer),
        ...patternShapes(parsedTokenizer.pre_tokenizer),
        ...patternShapes(parsedTokenizer.post_processor),
        ...patternShapes(parsedTokenizer.decoder),
    ]
    const uniqueShapes = [...new Set(shapes)].sort()
    if (uniqueShapes.join("\u0000") !== [...expected.patternShapes].sort().join("\u0000")) {
        mismatch("pattern shapes", describeList(uniqueShapes), describeList(expected.patternShapes))
    }
    const added = parsedTokenizer.added_tokens
    if (!Array.isArray(added) || added.length !== expected.addedTokens) {
        mismatch(
            "added-token count",
            Array.isArray(added) ? String(added.length) : "not an array",
            String(expected.addedTokens),
        )
    }
    const model = isRecord(parsedTokenizer.model) ? parsedTokenizer.model : {}
    for (const [field, actual, want] of [
        ["ignore_merges", model.ignore_merges ?? null, expected.bpe.ignoreMerges],
        ["byte_fallback", model.byte_fallback ?? null, expected.bpe.byteFallback],
        ["fuse_unk", model.fuse_unk ?? null, expected.bpe.fuseUnk],
        ["unk_token", model.unk_token ?? null, expected.bpe.unkToken],
    ] as const) {
        if (actual !== want) {
            mismatch(`model ${field}`, JSON.stringify(actual), JSON.stringify(want))
        }
    }
}

/** The `@huggingface/tokenizers` surface this rule uses — narrowed, never imported by literal. */
interface HfTokenizerLike {
    encode(text: string, options?: { add_special_tokens?: boolean }): { readonly ids: ArrayLike<number> }
}

type HfTokenizerConstructor = new (tokenizer: object, config: object) => HfTokenizerLike

function parseJsonAsset(profileId: string, label: string, bytes: Uint8Array): unknown {
    try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    } catch (cause) {
        // Reached for real by the wrong-asset control: Kimi's `tiktoken.model` is a base64 ranks
        // table, not JSON, so it is refused BEFORE any count rather than counted by a rule nobody
        // qualified.
        throw tokenizerSchemaError(
            profileId,
            `${profileId}'s ${label} is not valid UTF-8 JSON; these bytes are not a Hugging-Face tokenizer document`,
            cause,
        )
    }
}

/**
 * Build the count primitive from verified bytes and the imported loader module.
 *
 * Order (design Rev 2 §8): parse → VALIDATE the pinned pipeline on the parsed source → clear
 * `added_tokens` → construct → encode with `add_special_tokens: false`. Validating after clearing
 * would erase the evidence about the pinned source shape before checking it, which is why the order
 * is stated rather than left to reading order.
 *
 * ⚠ DEVIATION FROM Rev 2 §8, STATED: it asks for a DEEP CLONE before clearing `added_tokens`. This
 * mutates the parsed object in place instead. The clone's purpose is that the validated object and
 * the constructed one are provably the same content — but the parsed object here is local to this
 * build and discarded immediately after, so nothing else can observe the mutation, while cloning
 * Gemma's 32,169,626-byte document would roughly double a peak RSS B1 already measured at 257.0 MiB
 * (Node) / 406.5 MiB (Bun). Order, not copying, is what Rev 2's requirement protects, and the order
 * is preserved exactly. This also matches B1's measured-conforming prototype, which did not clone.
 */
export function createHfJsonPrimitive(input: VerifiedVocabulary): (text: string) => number {
    const profileId =
        qualifiedProfilesByAsset.get(input.asset.assetId) ??
        (() => {
            throw tokenizerSchemaError(
                "hfJsonLiteral",
                `No Hugging-Face profile is registered for vocabulary ${input.asset.assetId}`,
            )
        })()
    const exported = (input.loaderModule as { Tokenizer?: unknown }).Tokenizer
    if (typeof exported !== "function") {
        throw tokenizerSchemaError(
            profileId,
            `${input.loaderAsset.packageName} exported no Tokenizer constructor from ${input.loaderAsset.entry}`,
        )
    }
    const tokenizerJson = parseJsonAsset(profileId, "vocabulary", input.primary)
    assertPinnedPipeline(profileId, tokenizerJson)
    const configFile = input.asset.dataFiles[0]?.file
    if (configFile === undefined) {
        throw tokenizerSchemaError(
            profileId,
            `${input.asset.assetId} ships no tokenizer configuration; this rule passes the pinned configuration to the backend`,
        )
    }
    const tokenizerConfig = parseJsonAsset(profileId, configFile, input.dataFile(configFile))
    // THE DEFINING ACT of the literal rule — see the module note on `special: false` added tokens.
    ;(tokenizerJson as JsonRecord).added_tokens = []
    let tokenizer: HfTokenizerLike
    try {
        tokenizer = new (exported as HfTokenizerConstructor)(
            tokenizerJson as object,
            tokenizerConfig as object,
        )
    } catch (cause) {
        throw tokenizerSchemaError(
            profileId,
            `${input.loaderAsset.packageName} refused ${profileId}'s pinned tokenizer document`,
            cause,
        )
    }
    return (text: string): number =>
        tokenizer.encode(toWellFormed(text), { add_special_tokens: false }).ids.length
}

export const GLM_5_3_BODY_COUNTER_DESCRIPTOR = qualifiedProfileDescriptor("glm53Literal")
export const DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR =
    qualifiedProfileDescriptor("deepseekV4ProLiteral")
export const GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR =
    qualifiedProfileDescriptor("gemma4E4bItLiteral")

/**
 * One profile's preparation path. No synchronous counterpart, deliberately — the CJS entry is a
 * DIFFERENT unpinned artifact (`dist/tokenizers.cjs`, 100,034 B), so a sync path would trade the
 * trust order for convenience.
 */
export function loadHfJsonBodyCounter(
    profileId: string,
    options: VocabularyAssetLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    return loadVocabularyCounter(profileId, options, {
        ruleId: HF_JSON_RULE_ID,
        build: createHfJsonPrimitive,
    })
}

export function loadGlm53BodyCounter(
    options: VocabularyAssetLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    return loadHfJsonBodyCounter("glm53Literal", options)
}

export function loadDeepseekV4ProBodyCounter(
    options: VocabularyAssetLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    return loadHfJsonBodyCounter("deepseekV4ProLiteral", options)
}

export function loadGemma4E4bItBodyCounter(
    options: VocabularyAssetLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    return loadHfJsonBodyCounter("gemma4E4bItLiteral", options)
}
