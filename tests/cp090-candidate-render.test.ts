/**
 * CP-ctx-090 Revision 8 — the replay instrument's render path (scripts/cp090-candidate-render.ts) keeps
 * returning the shipping texts: the system text for each mode and tool set, the T display and the hints.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    candidateDisplay,
    candidateHints,
    candidateNote,
    candidateSystemText,
} from "../scripts/cp090-candidate-render"
import { appliedCompressNote } from "../lib/messages/applied-call-note"
import { MISSING_CONTENT_HINT, MISSING_SUMMARY_HINT, missingContentHint, missingSummaryHint } from "../lib/tools/argument-hints"
import { CP090_R8_RENDERS } from "./cp090-r8-prompt-fences"
import { CP090_RENDERS } from "./cp090-prompt-fences"
import { CP091_PLAN_INSERT } from "./cp091-prompt-fences"

const INPUT = {
    topic: "Release checks",
    content: { startId: "msg3778", endId: "msg3843", summary: "The release checks passed after the fixture repair. ".repeat(4) },
}
const QUEUED = "Queued compress for message range msg3778 to msg3843: 66 message(s) planned for summary replacement."
const count = (text: string, part: string) => text.split(part).length - 1

describe("CP-ctx-090 r8 candidate render path", () => {
    it("renders each mode's system text with the Revision 8 clause for the tool set, and CP-ctx-091's Plan sentences", () => {
        for (const mode of ["optimize", "cyclic", "compact"] as const) {
            const all = candidateSystemText({ mode })
            assert.equal(count(all, CP090_R8_RENDERS[0].proposed.trim()), 1, `${mode}: both tools`)
            assert.equal(count(all, CP091_PLAN_INSERT.trim()), 1, `${mode}: CP-ctx-091 Plan`)
            assert.ok(!all.includes("<mode-") && !all.includes("arguments omitted"), mode)
            const compressOnly = candidateSystemText({ mode, tools: ["compress", "prune"] })
            assert.equal(count(compressOnly, CP090_R8_RENDERS[1].proposed.trim()), 1, `${mode}: compress only`)
            const distillOnly = candidateSystemText({ mode, tools: ["extract-distill"] })
            assert.equal(count(distillOnly, CP090_RENDERS[2].proposed.trim()), 1, `${mode}: extract-distill only`)
            const off = candidateSystemText({ mode, display: false })
            assert.ok(!off.includes("Once applied,"), `${mode}: display off removes the sentence`)
        }
        assert.ok(candidateSystemText({ mode: "compact" }).includes("It is available whenever this mode is in work phase."))
        assert.ok(!candidateSystemText({ mode: "optimize" }).includes("It is available whenever this mode is in work phase."))
    })
    it("returns the shipping display, note and hints", () => {
        const note = appliedCompressNote(INPUT, 35)!
        assert.deepEqual(candidateDisplay(INPUT, 35, QUEUED), { input: {}, output: note, basis: "token" })
        assert.equal(candidateNote(INPUT, 35), note)
        assert.equal(candidateNote(INPUT, 35, "system-reminder"), `<system-reminder>${note.slice("ICM · ".length)}</system-reminder>`)
        assert.equal(candidateDisplay({ ...INPUT, content: { ...INPUT.content, summary: "ok" } }, 35, "ok"), undefined, "a call that does not shrink keeps its form")
        assert.deepEqual(candidateHints(), { content: `- content: ${MISSING_CONTENT_HINT}`, summary: `- content.summary: ${MISSING_SUMMARY_HINT}` })
        assert.deepEqual(candidateHints(false), { content: `- content: ${missingContentHint(false)}`, summary: `- content.summary: ${missingSummaryHint(false)}` })
    })
})
