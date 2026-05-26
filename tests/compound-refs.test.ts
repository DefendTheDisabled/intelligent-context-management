import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    extractFragment,
    parseCompoundRef,
    isCompoundRef,
    isMessageRef,
} from "../lib/messages/utils.js"

// ================================================================
// extractFragment — Call ID → fragment for compound ref construction
// ================================================================
describe("extractFragment", () => {
    it("Anthropic callID with toolu_ prefix → strips prefix, takes first 6 chars", () => {
        assert.equal(extractFragment("toolu_01NFqKabcdefghij"), "01NFqK")
    })

    it("OpenAI callID with call_ prefix → strips prefix, takes first 6 chars", () => {
        assert.equal(extractFragment("call_abcdef123456"), "abcdef")
    })

    it("unknown prefix → uses last 6 chars", () => {
        assert.equal(extractFragment("unknown_abcdef123456"), "123456")
    })

    it("short callID (< 6 chars after prefix) → returns what's available", () => {
        assert.equal(extractFragment("toolu_abc"), "abc")
    })

    it("custom length parameter (8 chars for collision extension)", () => {
        assert.equal(extractFragment("toolu_01NFqKmnopqrst", 8), "01NFqKmn")
    })

    it("empty string edge case", () => {
        assert.equal(extractFragment(""), "")
    })

    it("exact prefix with nothing after → empty string", () => {
        assert.equal(extractFragment("toolu_"), "")
    })

    it("call_ prefix with exactly 6 chars after", () => {
        assert.equal(extractFragment("call_abcdef"), "abcdef")
    })

    it("no recognized prefix with short string → returns all (last N)", () => {
        assert.equal(extractFragment("abc"), "abc")
    })
})

// ================================================================
// parseCompoundRef — Decompose compound ref into components
// ================================================================
describe("parseCompoundRef", () => {
    it("valid compound ref msg0005-01NFqK → parses correctly", () => {
        const result = parseCompoundRef("msg0005-01NFqK")
        assert.deepEqual(result, {
            messageRef: "msg0005",
            fragment: "01NFqK",
        })
    })

    it("valid with 5-digit message msg10000-abcdef", () => {
        const result = parseCompoundRef("msg10000-abcdef")
        assert.deepEqual(result, {
            messageRef: "msg10000",
            fragment: "abcdef",
        })
    })

    it("valid with 8-char fragment (collision extension)", () => {
        const result = parseCompoundRef("msg0005-01NFqKmn")
        assert.deepEqual(result, {
            messageRef: "msg0005",
            fragment: "01NFqKmn",
        })
    })

    it("invalid — no hyphen → null", () => {
        assert.equal(parseCompoundRef("msg0005abcdef"), null)
    })

    it("invalid — no msg prefix → null", () => {
        assert.equal(parseCompoundRef("ref0005-abcdef"), null)
    })

    it("invalid — fragment too short (< 6 chars) → null", () => {
        assert.equal(parseCompoundRef("msg0005-abc"), null)
    })

    it("invalid — empty string → null", () => {
        assert.equal(parseCompoundRef(""), null)
    })

    it("invalid — fragment too long (> 8 chars) → null", () => {
        assert.equal(parseCompoundRef("msg0005-abcdefghi"), null)
    })

    it("invalid — message ref too short (< 4 digits) → null", () => {
        assert.equal(parseCompoundRef("msg05-abcdef"), null)
    })
})

// ================================================================
// isCompoundRef — Validate compound ref format
// ================================================================
describe("isCompoundRef", () => {
    it("valid refs → true", () => {
        assert.equal(isCompoundRef("msg0005-01NFqK"), true)
        assert.equal(isCompoundRef("msg10000-abcdef"), true)
        assert.equal(isCompoundRef("msg0005-01NFqKmn"), true) // 8-char fragment
    })

    it("message-only refs (msg0005) → false", () => {
        assert.equal(isCompoundRef("msg0005"), false)
    })

    it("random strings → false", () => {
        assert.equal(isCompoundRef("hello"), false)
        assert.equal(isCompoundRef(""), false)
        assert.equal(isCompoundRef("ref0005-abcdef"), false)
    })

    it("too-short fragment → false", () => {
        assert.equal(isCompoundRef("msg0005-abc"), false)
    })
})

// ================================================================
// isMessageRef — Validate message-level ref format (no fragment)
// ================================================================
describe("isMessageRef", () => {
    it("valid message refs → true", () => {
        assert.equal(isMessageRef("msg0005"), true)
        assert.equal(isMessageRef("msg10000"), true)
    })

    it("compound refs → false", () => {
        assert.equal(isMessageRef("msg0005-01NFqK"), false)
    })

    it("empty/random → false", () => {
        assert.equal(isMessageRef(""), false)
        assert.equal(isMessageRef("hello"), false)
        assert.equal(isMessageRef("msg"), false)
    })

    it("too few digits (< 4) → false", () => {
        assert.equal(isMessageRef("msg05"), false)
    })

    it("too many digits (> 5) → false", () => {
        assert.equal(isMessageRef("msg100000"), false)
    })
})
