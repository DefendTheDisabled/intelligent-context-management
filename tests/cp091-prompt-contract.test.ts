/**
 * CP-ctx-091 — whole-context planning. The CP's §3 texts ship exactly, in the sources, renders and
 * directives each names, and nothing else changed from the CP's base. The fence data is generated
 * from the CP itself (tests/cp091-prompt-fences.ts); the runtime directives are pinned in
 * cp065-modes (entry) and cache-injection-gating (checkpoint) against the same constants.
 */
import { beforeCp090r8, CP090_R8_PROVENANCE } from "./cp090-r8-prompt-fences.js"
import { beforeCp094 } from "./cp094-source-fences.js"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { processConditionals, renderSystemPrompt, type ToolFlags } from "../lib/prompts/index.js"
import { SYSTEM } from "../lib/prompts/_codegen/system.generated.js"
import { MODE_COMPACT } from "../lib/prompts/_codegen/mode-compact.generated.js"
import { MODE_OPTIMIZE } from "../lib/prompts/_codegen/mode-optimize.generated.js"
import { MODE_CYCLIC } from "../lib/prompts/_codegen/mode-cyclic.generated.js"
import {
    CP091_COMPACT_BEFORE,
    CP091_COST_CLAUSE,
    CP091_INIT,
    CP091_ONE_PLAN,
    CP091_PLAN_INSERT,
    CP091_PROVENANCE,
    CP091_SOURCE_PAIRS,
    beforeCp091,
} from "./cp091-prompt-fences.js"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
/** The CP's base: agent/icm3-copyfix's tip (CP-ctx-090 applied) when agent/icm3-reach was cut. */
const BASE = "314114bd"

const lf = (text: string): string => text.replaceAll("\r\n", "\n")
const read = (rel: string): string => lf(readFileSync(join(ROOT, rel), "utf8"))
const baseCache = new Map<string, string>()
function atBase(rel: string): string {
    let text = baseCache.get(rel)
    if (text === undefined) {
        const shown = spawnSync("git", ["show", `${BASE}:${rel}`], { cwd: ROOT, encoding: "utf8" })
        assert.equal(shown.status, 0, `git show ${BASE}:${rel}: ${shown.stderr}`)
        text = lf(shown.stdout)
        baseCache.set(rel, text)
    }
    return text
}
/** A prompt source without its leading provenance comment: the payload the generator emits. */
const payload = (source: string): string => source.replace(/^<!--[^\n]*-->\n/, "")
function count(haystack: string, needle: string): number {
    assert.ok(needle.length > 0, "count() needs a non-empty needle")
    return haystack.split(needle).length - 1
}

const PROMPTS = [
    "lib/prompts/system.md",
    "lib/prompts/mode-compact.md",
    "lib/prompts/mode-optimize.md",
    "lib/prompts/mode-cyclic.md",
] as const
const EDITED = [...PROMPTS, "lib/messages/inject.ts"] as const
const isPrompt = (rel: string): boolean => rel.endsWith(".md")
const GENERATED: Record<(typeof PROMPTS)[number], string> = {
    "lib/prompts/system.md": SYSTEM,
    "lib/prompts/mode-compact.md": MODE_COMPACT,
    "lib/prompts/mode-optimize.md": MODE_OPTIMIZE,
    "lib/prompts/mode-cyclic.md": MODE_CYCLIC,
}
const MODE_SECTION = { compact: "3.4", optimize: "3.5", cyclic: "3.6" } as const

type Mode = "optimize" | "cyclic" | "compact"
const modeOf = (flags: ToolFlags): Mode =>
    flags.modeCompact ? "compact" : flags.modeOptimize ? "optimize" : "cyclic"

/**
 * A constructed matrix of capability views, in all three modes: staging tools, promotion, placeholders,
 * awareness, notice history (with stored notices, co-varied), the host's instruction-refresh seam (its
 * compact paragraph sits beside C2's cost beat), and the four protection flags (co-varied). Not every
 * production flag combination: the notice and protection flags each move together.
 */
function* capabilityViews(): Generator<ToolFlags> {
    for (const distill of [false, true])
        for (const compress of [false, true])
            for (const prune of [false, true]) {
                if (!distill && !compress && !prune) continue // no staging tool: no prompt renders
                for (const promotionEnabled of [false, true])
                    for (const appliedCallPlaceholders of [false, true])
                        for (const contextAwareness of [false, true])
                            for (const noticeHistory of [false, true])
                                for (const instructionRefresh of [false, true])
                                    for (const protection of [false, true])
                                        for (const mode of [
                                            "optimize",
                                            "cyclic",
                                            "compact",
                                        ] as const)
                                            yield {
                                                distill,
                                                compress,
                                                prune,
                                                promotionEnabled,
                                                appliedCallPlaceholders,
                                                contextAwareness,
                                                noticeHistory,
                                                storedNotices: noticeHistory,
                                                instructionRefresh,
                                                taskProtected: protection,
                                                managedProtected: protection,
                                                blocksProtected: protection,
                                                bodyProtection: protection,
                                                modeOptimize: mode === "optimize",
                                                modeCompact: mode === "compact",
                                            }
            }
}

/** The renderer's composition over chosen sources (calibrated below against the shipped renderer). */
function reconstruct(flags: ToolFlags, sources: (rel: string) => string): string {
    const body = payload(sources(`lib/prompts/mode-${modeOf(flags)}.md`)).replace(
        "{{assessment-checkpoint-protocol}}",
        payload(sources("lib/prompts/assessment-checkpoint-protocol.md")).trim(),
    )
    return (
        processConditionals(payload(sources("lib/prompts/system.md")), flags) + "\n\n" + body.trim()
    )
}

describe("CP-ctx-091 - the approved C1-C7 texts ship exactly, and nothing else moved", () => {
    it("the fences are the CP's eleven, by section and file, each a real change", () => {
        assert.deepEqual(
            CP091_SOURCE_PAIRS.map((pair) => `${pair.section} ${pair.file}`),
            [
                "3.1 lib/prompts/system.md",
                "3.2 lib/prompts/system.md",
                "3.3 lib/prompts/system.md",
                "3.4 lib/prompts/mode-compact.md",
                "3.4 lib/prompts/mode-compact.md",
                "3.4 lib/prompts/mode-compact.md",
                "3.5 lib/prompts/mode-optimize.md",
                "3.5 lib/prompts/mode-optimize.md",
                "3.6 lib/prompts/mode-cyclic.md",
                "3.7 lib/messages/inject.ts",
                "3.7 lib/messages/inject.ts",
            ],
        )
        for (const pair of CP091_SOURCE_PAIRS)
            assert.notEqual(pair.current, pair.proposed, pair.section)
    })

    it("each PROPOSED occurs once in its source and each CURRENT is gone", () => {
        for (const pair of CP091_SOURCE_PAIRS) {
            const text = read(pair.file)
            assert.equal(
                count(text, pair.proposed),
                1,
                `${pair.section} ${pair.file}: PROPOSED once`,
            )
            assert.equal(count(text, pair.current), 0, `${pair.section} ${pair.file}: CURRENT gone`)
        }
    })

    it("CALIBRATION: a one-space and a one-word confusable of each PROPOSED do not match", () => {
        for (const pair of CP091_SOURCE_PAIRS) {
            const text = read(pair.file)
            const oneSpace = pair.proposed.replace(" ", () => "  ")
            const oneWord = pair.proposed.replace(/[A-Za-z]{4,}/, (word) => `${word}s`)
            assert.notEqual(oneSpace, pair.proposed)
            assert.notEqual(oneWord, pair.proposed)
            assert.equal(count(text, oneSpace), 0, `${pair.section}: a doubled space`)
            assert.equal(count(text, oneWord), 0, `${pair.section}: a changed word`)
        }
    })

    it("each edited source is its base with exactly its fences applied, and the inverse restores the base", () => {
        for (const rel of EDITED) {
            const base = isPrompt(rel) ? payload(atBase(rel)) : atBase(rel)
            let expected = base
            for (const pair of CP091_SOURCE_PAIRS.filter((candidate) => candidate.file === rel)) {
                assert.equal(
                    count(expected, pair.current),
                    1,
                    `${rel} ${pair.section}: CURRENT in the base once`,
                )
                expected = expected.replace(pair.current, () => pair.proposed)
            }
            // CP-ctx-094 C-2 (inject.ts's staged-queue status label) landed after this CP; its exact inverse comes first.
            const actual = isPrompt(rel) ? payload(read(rel)) : beforeCp094(read(rel))
            // CP-ctx-090 Revision 8 (system.md's applied-call clause) landed after this CP; its exact inverse comes first.
            assert.equal(beforeCp090r8(actual), expected, `${rel}: only the approved texts differ from the base`)
            assert.equal(beforeCp091(actual), base, `${rel}: beforeCp091 restores the base`)
        }
    })

    it("each edited prompt source carries CP-ctx-091's provenance line only, and its payload is the generated constant", () => {
        for (const rel of PROMPTS) {
            const source = read(rel)
            const latest = rel === "lib/prompts/system.md" ? CP090_R8_PROVENANCE : CP091_PROVENANCE
            assert.match(source.slice(0, source.indexOf("\n")), latest, `${rel}: line 1`)
            assert.equal(
                count(source, "<!--"),
                1,
                `${rel}: one comment only - latest-only provenance`,
            )
            assert.equal(
                lf(GENERATED[rel]),
                payload(source),
                `${rel}: generated constant is the payload`,
            )
        }
    })

    it("every capability view: the Plan sentences, priced cost beat, one-plan sentence and mode texts render once; compact entry assesses the whole context", () => {
        let views = 0
        for (const flags of capabilityViews()) {
            const render = renderSystemPrompt(flags)
            const mode = modeOf(flags)
            const at = `${mode} ${JSON.stringify(flags)}`
            // CALIBRATION (positive): the reconstruction path reproduces the shipped renderer exactly.
            assert.equal(reconstruct(flags, read), render, `${at}: reconstruction calibrated`)
            assert.equal(count(render, CP091_PLAN_INSERT.trim()), 1, `${at}: C1 Plan sentences`)
            assert.equal(
                count(render, CP091_COST_CLAUSE.proposed),
                1,
                `${at}: C2 priced application`,
            )
            assert.equal(
                count(render, CP091_ONE_PLAN),
                1,
                `${at}: C2 one-plan sentence in every mode`,
            )
            assert.equal(
                count(render, CP091_COMPACT_BEFORE),
                0,
                `${at}: C2 compact's old sentence gone`,
            )
            assert.equal(
                count(render, CP091_INIT.proposed),
                mode === "compact" ? 1 : 0,
                `${at}: C3`,
            )
            assert.equal(count(render, CP091_INIT.current), 0, `${at}: C3 old entry sentence gone`)
            for (const [other, section] of Object.entries(MODE_SECTION))
                for (const pair of CP091_SOURCE_PAIRS.filter(
                    (candidate) => candidate.section === section,
                ))
                    assert.equal(
                        count(render, pair.proposed),
                        other === mode ? 1 : 0,
                        `${at}: ${section} in ${other} only`,
                    )
            assert.ok(!render.includes("<mode-"), `${at}: no marker survives rendering`)
            // The inverse restores the base render, and (CALIBRATION, negative) the base differs.
            const base = reconstruct(flags, atBase)
            assert.equal(beforeCp091(render), base, `${at}: render inverted to the base`)
            assert.notEqual(render, base, `${at}: the base render differs`)
            views++
        }
        // 7 staging-tool subsets x promotion x placeholders x awareness x notices x refresh x protection x 3 modes
        assert.equal(views, 7 * 2 * 2 * 2 * 2 * 2 * 2 * 3)
    })

    it("CALIBRATION: the inverse is exact, not a loose eraser", () => {
        const plan = CP091_PLAN_INSERT.replace("whole context", "entire context")
        assert.equal(beforeCp091(plan), plan, "a changed Plan sentence is left as it is")
        const cost = CP091_COST_CLAUSE.proposed.replace("however small", "however large")
        assert.equal(beforeCp091(cost), cost, "a changed cost clause is left as it is")
        const init = CP091_INIT.proposed.replace("whole context", "entire context")
        assert.notEqual(init, CP091_INIT.proposed, "the confusable differs")
        assert.equal(beforeCp091(init), init, "a changed entry sentence is left as it is")
        // An optimize render already carried the one-plan sentence; only a compact render reverts it.
        const tools = { distill: false, prune: false, compress: true }
        const optimize = renderSystemPrompt({ ...tools, modeOptimize: true })
        assert.equal(
            count(beforeCp091(optimize), CP091_ONE_PLAN),
            1,
            "optimize keeps the one-plan sentence",
        )
        const compact = renderSystemPrompt({ ...tools, modeCompact: true })
        assert.equal(
            count(beforeCp091(compact), CP091_COMPACT_BEFORE),
            1,
            "compact gets its old sentence back",
        )
    })
})
