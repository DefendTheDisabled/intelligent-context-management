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

// ================================================================
// Stage B audit-remediation: mode-prompt three-surface coherence.
//   (1) mode-cyclic.md no longer cites the RETIRED "context status line" as the
//       management signal — Stage B made phase state live in the U1 phase
//       indicator + the `ICM ·` entry directive; status is now a plain bracket.
//   (2) mode-optimize.md gives the Assessment-Checkpoint Protocol a titled home
//       so system.md's "your mode's Assessment-Checkpoint Protocol" invocation
//       has a keystone match (M-4).
// ================================================================
describe("Stage B audit-remediation: mode-prompt three-surface coherence", () => {
    const baseFlags = { distill: true, compress: true, prune: true, contextAwareness: true }

    it("mode-cyclic: no longer names the 'context status line' as the management signal", () => {
        const rendered = renderSystemPrompt({ ...baseFlags, modeOptimize: false })
        // Positive control: the rewritten three-surface paragraph is present, so the
        // doesNotMatch below is meaningful (proves mode-cyclic actually rendered).
        assert.match(
            rendered,
            /the primary signal that tools are licensed and the phase has begun/,
            "mode-cyclic three-surface paragraph rendered",
        )
        assert.doesNotMatch(
            rendered,
            /context status line/,
            "stale single-vehicle signal phrase removed from mode-cyclic",
        )
    })

    it("mode-optimize: the Assessment-Checkpoint Protocol has a titled lead-in (keystone match)", () => {
        const rendered = renderSystemPrompt({ ...baseFlags, modeOptimize: true })
        assert.match(
            rendered,
            /\*\*Assessment-Checkpoint Protocol\.\*\* An assessment checkpoint asks you to stop and assess/,
            "mode-optimize defines the titled Protocol that system.md invokes",
        )
    })
})
