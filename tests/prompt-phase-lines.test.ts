import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { renderSystemPrompt } from "../lib/prompts/index.js"

// ================================================================
// Pass 3 (CP-ICM-injection-redesign §9 Stage B step 6): the static
// "WORK PHASE. Respect phase boundaries." standing line is removed from
// mode-optimize.md and mode-cyclic.md. Phase STATE is owned by the B2
// byte-stable phase indicator (U1, every step). "respect phase boundaries"
// remains DEFINED as the Phase Discipline protocol (system.md, A5) and is
// INVOKED by the notices — so the protocol must still be present.
// ================================================================
describe("Pass 3: no static WORK PHASE line in the rendered mode prompts", () => {
    // The capitalized standing line — distinct from system.md's lowercase
    // "respect phase boundaries" protocol invocation and its backtick `WORK PHASE`
    // indicator descriptions.
    const STATIC_LINE = /WORK PHASE\. Respect phase boundaries\./
    const baseFlags = { distill: true, compress: true, prune: true, contextAwareness: true }

    it("mode-optimize: static 'WORK PHASE. Respect phase boundaries.' line is gone", () => {
        const rendered = renderSystemPrompt({ ...baseFlags, modeOptimize: true })
        assert.doesNotMatch(
            rendered,
            STATIC_LINE,
            "static WORK PHASE line removed from mode-optimize (B2 indicator owns phase state)",
        )
    })

    it("mode-cyclic: static 'WORK PHASE. Respect phase boundaries.' line is gone", () => {
        const rendered = renderSystemPrompt({ ...baseFlags, modeOptimize: false })
        assert.doesNotMatch(
            rendered,
            STATIC_LINE,
            "static WORK PHASE line removed from mode-cyclic (B2 indicator owns phase state)",
        )
    })

    it("the Phase Discipline protocol (the invocation target) remains defined", () => {
        const rendered = renderSystemPrompt({ ...baseFlags, modeOptimize: true })
        assert.match(rendered, /## Phase Discipline/, "Phase Discipline section present in system.md")
        assert.match(
            rendered,
            /respect phase boundaries/,
            "the lowercase protocol invocation phrase is still defined",
        )
    })
})
