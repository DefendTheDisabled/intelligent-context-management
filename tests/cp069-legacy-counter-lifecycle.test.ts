/**
 * CP-ctx-069 — LIFECYCLE OF THE ONE REUSED TOKENIZER, observed in a fresh module graph.
 *
 * `cp069-legacy-counter-reuse.test.ts` proves the counts are identical (T1) and that reuse is fast
 * (T2). Neither can see WHEN the instance is built or whether it is freed, and those are what the
 * CP's memory position rests on (P2/P3): no process pays for the instance until its first non-empty
 * legacy count, and one built instance is kept rather than rebuilt. An eager module-level build, or
 * an empty count that builds, would cost every GPT-only process tens of MB while every other test
 * stayed green.
 *
 * ⚠ THIS FILE MUST NOT STATICALLY IMPORT `lib/`. node:test runs each test file in its own process,
 * so the module graph here is fresh; the library's exported `getTokenizer` is instrumented BEFORE
 * the primitive is first imported, and the primitive's ESM import of the CommonJS package binds the
 * instrumented export. A static import of anything reaching `legacy-body-counter` would load it
 * first and observe nothing.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"

type Tokenizer = ReturnType<typeof import("@anthropic-ai/tokenizer").getTokenizer>

const require = createRequire(import.meta.url)
const library = require("@anthropic-ai/tokenizer") as {
    getTokenizer: () => Tokenizer
    countTokens: (text: string) => number
}
const realGetTokenizer = library.getTokenizer

let constructions = 0
let frees = 0
let failNextConstruction: Error | null = null
library.getTokenizer = () => {
    constructions++
    if (failNextConstruction) {
        const error = failNextConstruction
        failNextConstruction = null
        throw error
    }
    const tokenizer = realGetTokenizer()
    const realFree = tokenizer.free.bind(tokenizer)
    tokenizer.free = () => {
        frees++
        realFree()
    }
    return tokenizer
}

describe("CP-ctx-069 — the legacy counter's tokenizer lifecycle", () => {
    it("builds lazily on the first non-empty count, retries a failed build, then keeps one unfreed instance", async () => {
        const { countLegacyBody } = await import("../lib/accounting/legacy-body-counter.js")
        assert.equal(constructions, 0, "importing the primitive builds nothing (P2)")

        assert.equal(countLegacyBody(""), 0)
        assert.equal(constructions, 0, "an empty count builds nothing")

        const sentinel = new Error("injected construction failure")
        failNextConstruction = sentinel
        assert.throws(
            () => countLegacyBody("first"),
            (error) => error === sentinel,
        )
        assert.equal(constructions, 1, "PREMISE: the failing build was attempted")

        // The library's own countTokens calls its module-internal getTokenizer, not the export, so
        // it is an oracle that leaves the counters alone.
        assert.equal(countLegacyBody("hello world"), library.countTokens("hello world"))
        assert.equal(constructions, 2, "a failed build is retried by the next count")

        for (let i = 0; i < 50; i++) {
            assert.equal(countLegacyBody(`body ${i}`), library.countTokens(`body ${i}`))
        }
        assert.equal(constructions, 2, "later counts reuse the one instance (P3)")
        assert.equal(frees, 0, "the instance is never freed")
    })
})
