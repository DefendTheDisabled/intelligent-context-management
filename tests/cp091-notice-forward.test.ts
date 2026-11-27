// Author: Partner-Opus (ses_def33de5bffedmBW9UfjtsIQH3) 2026-11-26T15:24-06:00
// CP-ctx-091 C7's forward map on rendered runtime directives (tests/cp091-prompt-fences.ts afterCp091Notice), which the
// v1-oracle notice comparisons (host-v2-a3-differential, host-v2-a3-phaseb) apply to pinned v1's side. It must map
// each directive to its own proposed span, touch nothing else, and invert exactly under beforeCp091.
import assert from "node:assert/strict"
import { test } from "node:test"
import { afterCp091Notice, beforeCp091, CP091_SOURCE_PAIRS } from "./cp091-prompt-fences"

const checkpoint = CP091_SOURCE_PAIRS.find((pair) => pair.section === "3.7" && pair.current.startsWith("ASSESSMENT CHECKPOINT."))!
const entry = CP091_SOURCE_PAIRS.find((pair) => pair.section === "3.7" && pair.current.startsWith("You are mapping"))!
// The entry directive's source span carries two template slots; render them as an optimize-mode render does.
const render = (source: string) => source.replace("${promoteClause}", ", promoting anything protected you *determined* needs to be refined")
    .replace('${state.resolvedMode === "compact" ? " through **Structured Context Renewal**" : ""}', "")

test("CP-091 forward: the checkpoint directive maps to its own proposed span", () => {
    const v1 = `ICM · ${checkpoint.current}`
    const r = afterCp091Notice(v1)
    assert.equal(r.text, `ICM · ${checkpoint.proposed}`)
    assert.deepEqual([r.checkpoint, r.entry], [1, 0])
    assert.equal(beforeCp091(r.text), v1, "exact inverse")
})

test("CP-091 forward: the management-entry directive maps to its own proposed span", () => {
    const v1 = `ICM · MANAGEMENT PHASE · cycle 1. ${render(entry.current)}`
    const r = afterCp091Notice(v1)
    assert.equal(r.text, `ICM · MANAGEMENT PHASE · cycle 1. ${render(entry.proposed)}`)
    assert.deepEqual([r.checkpoint, r.entry], [0, 1])
    assert.equal(beforeCp091(r.text), v1, "exact inverse")
})

test("CP-091 forward: confusable controls are left unchanged", () => {
    for (const text of [
        "Assess your context against that trajectory before you stage anything.",
        "Assess your context against that trajectory and the project's evolution.",
        `ICM · ${checkpoint.proposed}`,
        `ICM · ${render(entry.proposed)}`,
        "ICM · WORK PHASE",
    ]) {
        const r = afterCp091Notice(text)
        assert.equal(r.text, text, text)
        assert.deepEqual([r.checkpoint, r.entry], [0, 0], text)
    }
})
