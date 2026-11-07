import { createHash } from "node:crypto"
import type { OrdinaryBodyCounter } from "./ordinary-body-counter.js"

/**
 * Cost fix S3c: a process-wide memo of large body counts for the management-state valuation sites.
 *
 * A management-state request counts the same large texts again and again: the topology census and
 * observation spine value every shown unit on every management render, and the managed-output
 * valuations count the same before/after forms each time they run. The WASM tokenizer is by far the
 * dearer part of that work. A body counter's count is a pure function of the counter and the exact
 * text, so a known count can be reused.
 *
 * The key is the COUNTER INSTANCE (its descriptor - `profileId`, `algorithmRevision`, `assetId` - is
 * fixed for its lifetime; keying by instance rather than descriptor alone means two instances, a
 * test double or a recycled tokenizer instance included, never answer for each other), the text's
 * length in UTF-16 code units and the SHA-256 of its exact UTF-16 code units (a UTF-8 hash would let
 * two strings that differ in a lone surrogate share a key). The value is the count. No text is kept.
 * A batch keeps the incumbent semantics: one count of `texts.join(" ")`, under that string's key.
 *
 * Texts shorter than `minChars` are counted directly: hashing would cost more than it saves. The memo
 * is bounded by `maxEntries`, least recently used first; a count that throws is never cached. Only
 * the sites that opt in use it (`memoBodyCount` in ordinary-accounting.ts): ordinary accounting's own
 * figures and the tools count as before.
 */
export const COUNT_MEMO_DEFAULTS = { minChars: 4096, maxEntries: 32_768 } as const

const entries = new Map<string, number>()
const instanceTags = new WeakMap<OrdinaryBodyCounter, number>()
let nextTag = 0
const stats = { hits: 0, misses: 0, evictions: 0 }
let maxEntries: number = COUNT_MEMO_DEFAULTS.maxEntries

/** Test-only: a smaller LRU bound (undefined restores the default). Throws outside the test preload. */
export function setCountMemoLimitForTests(limit?: number): void {
    if (process.env.ICM_TEST_RAW_FREEZE !== "1") throw new Error("setCountMemoLimitForTests is a test-only seam")
    maxEntries = limit ?? COUNT_MEMO_DEFAULTS.maxEntries
    while (entries.size > maxEntries) { entries.delete(entries.keys().next().value!); stats.evictions++ }
}

/** The memo key for a large text, or undefined when the text is counted directly. */
export function countMemoKey(counter: OrdinaryBodyCounter, text: string): string | undefined {
    if (text.length < COUNT_MEMO_DEFAULTS.minChars) return undefined
    let tag = instanceTags.get(counter)
    if (tag === undefined) { tag = nextTag++; instanceTags.set(counter, tag) }
    return `${tag}:${text.length}:${createHash("sha256").update(Buffer.from(text, "utf16le")).digest("base64url")}`
}

export function countMemoGet(key: string): number | undefined {
    const found = entries.get(key)
    if (found === undefined) return undefined
    entries.delete(key)
    entries.set(key, found)
    stats.hits++
    return found
}

export function countMemoSet(key: string, value: number): void {
    stats.misses++
    entries.set(key, value)
    if (entries.size > maxEntries) {
        entries.delete(entries.keys().next().value!)
        stats.evictions++
    }
}

/** Diagnostics and tests: hits, misses, evictions and the retained entry count. */
export function countMemoStats(): { hits: number; misses: number; evictions: number; entries: number } {
    return { ...stats, entries: entries.size }
}
