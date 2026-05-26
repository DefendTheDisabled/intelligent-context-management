import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    findBoundary,
    executeExtractions,
    buildReplacementText,
} from "../lib/tools/distill.js"

// ================================================================
// findBoundary — Boundary string matching (SPEC §12.3)
// ================================================================
describe("findBoundary", () => {
    it("exact match found (single occurrence)", () => {
        const result = findBoundary("say hello world", "hello")
        assert(!("error" in result))
        assert.equal(result.index, 4)
        assert.equal(result.matchLength, 5)
    })

    it("exact match — multiple occurrences → error", () => {
        const result = findBoundary("hello world hello", "hello")
        assert("error" in result)
        assert.equal(result.error, "multiple matches")
    })

    it("case-insensitive match when no exact match exists", () => {
        // No exact "hello" in content (capital H), falls back to case-insensitive
        const result = findBoundary("say Hello world", "hello")
        assert(!("error" in result))
        assert.equal(result.index, 4)
        assert.equal(result.matchLength, 5)
    })

    it("case-insensitive — multiple matches → error", () => {
        // No exact "hello", but CI finds "Hello" and "HELLO"
        const result = findBoundary("Hello HELLO world", "hello")
        assert("error" in result)
        assert.equal(result.error, "multiple matches (case-insensitive)")
    })

    it("boundary not found at any priority → error", () => {
        const result = findBoundary("say hello world", "goodbye")
        assert("error" in result)
        assert.equal(result.error, "not found")
    })

    it("empty boundary string → multiple matches", () => {
        // indexOf("") returns 0; indexOf("", 1) returns 1 → two matches
        const result = findBoundary("abc", "")
        assert("error" in result)
        assert.equal(result.error, "multiple matches")
    })

    it("boundary at start of content", () => {
        const result = findBoundary("hello world", "hello")
        assert(!("error" in result))
        assert.equal(result.index, 0)
        assert.equal(result.matchLength, 5)
    })

    it("boundary at end of content", () => {
        const result = findBoundary("say hello", "hello")
        assert(!("error" in result))
        assert.equal(result.index, 4)
        assert.equal(result.matchLength, 5)
    })

    it("boundary that is the entire content", () => {
        const result = findBoundary("hello", "hello")
        assert(!("error" in result))
        assert.equal(result.index, 0)
        assert.equal(result.matchLength, 5)
    })

    it("content with repeated patterns (5 occurrences)", () => {
        const content = "fn a() fn b() fn c() fn d() fn e()"
        const result = findBoundary(content, "fn")
        assert("error" in result)
        assert.equal(result.error, "multiple matches")
    })

    it("whitespace-sensitive matching (extra spaces matter)", () => {
        // Double space in content vs single space in boundary — no match
        const result = findBoundary("say  hello world", "say hello")
        assert("error" in result)
        assert.equal(result.error, "not found")
    })

    it("exact match preferred over case-insensitive", () => {
        // Content has "HELLO" at 0 and exact "hello" at 12
        // Exact search finds "hello" at 12 (single occurrence) → returns it
        const result = findBoundary("HELLO world hello", "hello")
        assert(!("error" in result))
        assert.equal(result.index, 12, "exact match at end, not CI match at start")
    })
})

// ================================================================
// executeExtractions — All-or-nothing extraction (SPEC §12.2)
// ================================================================
describe("executeExtractions", () => {
    const content = "The quick brown fox jumps over the lazy dog"

    it("single extraction range — both boundaries found", () => {
        const result = executeExtractions(content, [
            { startString: "quick", endString: "fox" },
        ])
        assert(!("error" in result))
        assert.equal(result.ranges.length, 1)
        assert.equal(result.ranges[0].text, "quick brown fox")
    })

    it("single extraction — start not found → error with rangeIndex", () => {
        const result = executeExtractions(content, [
            { startString: "missing", endString: "fox" },
        ])
        assert("error" in result)
        assert.equal(result.rangeIndex, 1)
        assert.match(result.error, /start boundary not found/)
    })

    it("single extraction — end not found → error with rangeIndex", () => {
        const result = executeExtractions(content, [
            { startString: "quick", endString: "missing" },
        ])
        assert("error" in result)
        assert.equal(result.rangeIndex, 1)
        assert.match(result.error, /end boundary not found/)
    })

    it("multiple extraction ranges — all succeed", () => {
        const multi = "AAA start1 BBB end1 CCC start2 DDD end2 EEE"
        const result = executeExtractions(multi, [
            { startString: "start1", endString: "end1" },
            { startString: "start2", endString: "end2" },
        ])
        assert(!("error" in result))
        assert.equal(result.ranges.length, 2)
        assert.equal(result.ranges[0].text, "start1 BBB end1")
        assert.equal(result.ranges[1].text, "start2 DDD end2")
    })

    it("multiple extraction ranges — second fails → all-or-nothing", () => {
        const multi = "AAA start1 BBB end1 CCC"
        const result = executeExtractions(multi, [
            { startString: "start1", endString: "end1" },
            { startString: "start2", endString: "end2" },
        ])
        assert("error" in result)
        assert.equal(result.rangeIndex, 2, "second range failed")
    })

    it("overlapping extraction ranges processed independently", () => {
        const overlap = "AABBCCDDEE"
        const result = executeExtractions(overlap, [
            { startString: "AA", endString: "CC" },
            { startString: "BB", endString: "DD" },
        ])
        assert(!("error" in result))
        assert.equal(result.ranges.length, 2)
        assert.equal(result.ranges[0].text, "AABBCC")
        assert.equal(result.ranges[1].text, "BBCCDD")
    })

    it("end boundary searched AFTER start position (not from beginning)", () => {
        // "end" appears before "start" — must only match the one after start
        const ordered = "end AAA start BBB end"
        const result = executeExtractions(ordered, [
            { startString: "start", endString: "end" },
        ])
        assert(!("error" in result))
        assert.equal(result.ranges[0].text, "start BBB end")
    })

    it("extracted text includes both boundary strings (inclusive)", () => {
        const bracketed = "prefix [BEGIN] middle [END] suffix"
        const result = executeExtractions(bracketed, [
            { startString: "[BEGIN]", endString: "[END]" },
        ])
        assert(!("error" in result))
        const range = result.ranges[0]
        assert.equal(range.text, "[BEGIN] middle [END]")
        assert(range.text.startsWith("[BEGIN]"), "starts with start boundary")
        assert(range.text.endsWith("[END]"), "ends with end boundary")
    })

    it("multiple matches for start boundary → error", () => {
        const ambig = "start BBB start CCC end"
        const result = executeExtractions(ambig, [
            { startString: "start", endString: "end" },
        ])
        assert("error" in result)
        assert.match(result.error, /multiple matches for start boundary/)
    })

    it("multiple matches for end boundary (after start) → error", () => {
        const ambig = "start BBB end CCC end"
        const result = executeExtractions(ambig, [
            { startString: "start", endString: "end" },
        ])
        assert("error" in result)
        assert.match(result.error, /multiple matches for end boundary/)
    })

    it("case-insensitive fallback used in extraction", () => {
        const ciContent = "The Quick Brown Fox"
        const result = executeExtractions(ciContent, [
            { startString: "quick", endString: "fox" },
        ])
        assert(!("error" in result))
        // CI match positions, but extracted text from original content
        assert.equal(result.ranges[0].text, "Quick Brown Fox")
    })

    it("empty extractions array → returns empty ranges", () => {
        const result = executeExtractions(content, [])
        assert(!("error" in result))
        assert.equal(result.ranges.length, 0)
    })
})

// ================================================================
// buildReplacementText — Output construction (SPEC §12.2)
// ================================================================
describe("buildReplacementText", () => {
    it("extractions + distillation → full format with Distilled remainder", () => {
        const result = buildReplacementText(
            [{ text: "extracted content", startIdx: 0, endIdx: 17 }],
            "summary of remainder",
        )
        assert(result.startsWith("[extract-distill output]\n\n"))
        assert(result.includes("Extracted:\nextracted content"))
        assert(result.includes("Distilled remainder:\nsummary of remainder"))
    })

    it("extractions only (no distillation) → no Distilled section", () => {
        const result = buildReplacementText(
            [{ text: "extracted content", startIdx: 0, endIdx: 17 }],
            undefined,
        )
        assert(result.startsWith("[extract-distill output]"))
        assert(result.includes("Extracted:\nextracted content"))
        assert(!result.includes("Distilled"))
    })

    it("distillation only (no extractions) → 'Distilled:' label", () => {
        const result = buildReplacementText(undefined, "summary text")
        assert.equal(
            result,
            "[extract-distill output]\n\nDistilled:\nsummary text",
        )
    })

    it("multiple extractions in source order", () => {
        const result = buildReplacementText(
            [
                { text: "first range", startIdx: 0, endIdx: 11 },
                { text: "second range", startIdx: 20, endIdx: 32 },
            ],
            undefined,
        )
        assert(result.includes("Extracted:\nfirst range"))
        assert(result.includes("Extracted:\nsecond range"))
        const firstPos = result.indexOf("first range")
        const secondPos = result.indexOf("second range")
        assert(firstPos < secondPos, "first extraction appears before second")
    })

    it("[extract-distill output] is always the first line", () => {
        // Extractions + distillation
        const r1 = buildReplacementText(
            [{ text: "x", startIdx: 0, endIdx: 1 }],
            "y",
        )
        assert.equal(r1.split("\n")[0], "[extract-distill output]")

        // Distillation only
        const r2 = buildReplacementText(undefined, "y")
        assert.equal(r2.split("\n")[0], "[extract-distill output]")

        // Extractions only
        const r3 = buildReplacementText(
            [{ text: "x", startIdx: 0, endIdx: 1 }],
            undefined,
        )
        assert.equal(r3.split("\n")[0], "[extract-distill output]")
    })

    it("empty extractions array treated as no extractions", () => {
        const result = buildReplacementText([], "summary text")
        // Empty array → no "Extracted:" sections
        assert(!result.includes("Extracted:"))
        // Without extractions, uses "Distilled:" not "Distilled remainder:"
        assert(result.includes("Distilled:\nsummary text"))
    })

    it("neither extractions nor distillation → tag only", () => {
        const result = buildReplacementText(undefined, undefined)
        assert.equal(result, "[extract-distill output]\n\n")
    })

    it("three extractions + distillation → all sections present", () => {
        const result = buildReplacementText(
            [
                { text: "range-A", startIdx: 0, endIdx: 7 },
                { text: "range-B", startIdx: 10, endIdx: 17 },
                { text: "range-C", startIdx: 20, endIdx: 27 },
            ],
            "summary",
        )
        const extractedCount = (result.match(/Extracted:/g) || []).length
        assert.equal(extractedCount, 3)
        assert(result.includes("Distilled remainder:\nsummary"))
    })

    it("empty distillation string is falsy → skipped", () => {
        const result = buildReplacementText(
            [{ text: "x", startIdx: 0, endIdx: 1 }],
            "",
        )
        assert(!result.includes("Distilled"))
    })
})
