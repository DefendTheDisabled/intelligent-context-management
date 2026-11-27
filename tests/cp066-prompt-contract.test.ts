/**
 * CP-ctx-066 T5 - the P1-P4 prompt contract (CP §3.1-§3.9 and §3.13; §8 T5).
 *
 * THE FENCES ARE THE CP'S. `cp066-prompt-fences.ts` holds §3.1-§3.9's CURRENT and PROPOSED texts,
 * extracted programmatically from the CP (Revision 5, outer 1e6d3cd) by the same pass that applied
 * them; nothing here retypes approved text. The user approved these texts verbatim (UD-1), so a
 * failure here means the shipped prompt and the approved text have parted: change a shipped string
 * through a CP that changes its fence.
 *
 * `prompt-optimization-contract.test.ts` layers the same pairs over CP-ctx-062's fences and keeps
 * its whole-file check, so nothing else in `system.md` moved. Not proven here: how agents read the
 * text, which the CP's wording tests and outcome monitoring address (§10).
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import {
    loadPrompt as loadCurrentPrompt,
    renderSystemPrompt as renderCurrentPrompt,
    type ToolFlags,
} from "../lib/prompts/index.js"
import { SYSTEM as CURRENT_SYSTEM } from "../lib/prompts/_codegen/system.generated.js"
import { MODE_OPTIMIZE as CURRENT_MODE_OPTIMIZE } from "../lib/prompts/_codegen/mode-optimize.generated.js"
import { EXECUTE_MANAGEMENT as CURRENT_EXECUTE_MANAGEMENT } from "../lib/prompts/_codegen/execute-management.generated.js"
import { beforeCp065 } from "./cp065-prompt-fences.js"
import { CP066_FENCES, cp066Fence } from "./cp066-prompt-fences.js"
import { CP067_FENCES, CP067_B2_LEGEND } from "./cp067-prompt-fences.js"
import { beforeCp091, CP091_PROVENANCE } from "./cp091-prompt-fences.js"
import { CP090_R8_PROVENANCE } from "./cp090-r8-prompt-fences.js"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
/** The CP's source basis: its anchors and CURRENT texts were verified here. */
const BASE = "5dd75414cd3183f9d6aa0baf0d64e98c2de41092"

const lf = (text: string): string => text.replaceAll("\r\n", "\n")
// CP066's entire historical layer is retained; cp065-modes independently pins the new layer.
const SYSTEM = beforeCp065(lf(CURRENT_SYSTEM), "system.md")
const MODE_OPTIMIZE = beforeCp065(lf(CURRENT_MODE_OPTIMIZE), "mode-optimize.md")
const EXECUTE_MANAGEMENT = beforeCp065(lf(CURRENT_EXECUTE_MANAGEMENT), "execute-management.md")
const renderSystemPrompt = (flags: ToolFlags): string =>
    beforeCp065(lf(renderCurrentPrompt(flags)), "system.md")
const loadPrompt = (name: string): string =>
    beforeCp065(lf(loadCurrentPrompt(name)), "execute-management.md")
const read = (rel: string): string => lf(readFileSync(join(ROOT, rel), "utf8"))

/** Non-overlapping occurrences of a non-empty needle. */
function count(haystack: string, needle: string): number {
    assert.ok(needle.length > 0, "count() needs a non-empty needle")
    return haystack.split(needle).length - 1
}

const PROVENANCE =
    /^<!-- Edited by: Partner-Opus \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} \u2014 CP-ctx-066: [^\n]* -->$/
/**
 * CP-ctx-067 Part B edited `system.md` last, and provenance is latest-only (§3.13), so
 * that source's line 1 is Part B's. Both parts' pairs are layered below (`layer067`).
 */
const PROVENANCE_067 =
    /^<!-- Edited by: Partner-GPT \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} \u2014 CP-ctx-067 Part B[^\n]* -->$/
const LATEST_067 = new Set(["lib/prompts/system.md"])

/** CP-ctx-091 edited system.md and mode-optimize.md last, so their line 1 is its (latest-only). */
const LATEST_091 = new Set(["lib/prompts/system.md", "lib/prompts/mode-optimize.md"])

/** A prompt source without its provenance line: exactly the payload the generator emits. */
function payloadOf(rel: string): string {
    const source = read(rel)
    const eol = source.indexOf("\n")
    if (LATEST_091.has(rel)) {
        assert.match(
            source.slice(0, eol),
            rel === "lib/prompts/system.md" ? CP090_R8_PROVENANCE : CP091_PROVENANCE,
            `${rel}: line 1 is its latest provenance (CP-ctx-090 Revision 8 for system.md, else CP-ctx-091)`,
        )
    } else {
        assert.match(
            source.slice(0, eol),
            /^<!-- Edited by: Partner-GPT \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} — CP-ctx-065[^\n]* -->$/,
            `${rel}: line 1 is its latest CP-ctx-065 provenance`,
        )
    }
    assert.equal(count(source, "<!--"), 1, `${rel}: one comment only - latest-only provenance`)
    return beforeCp065(source.slice(eol + 1), rel)
}

/** CP-ctx-067 Part A's pairs for one source, applied after CP-ctx-066's (each CURRENT once). */
function layer067(text: string, file: string): string {
    let out = text
    for (const fence of CP067_FENCES.filter((candidate) => candidate.file === file)) {
        assert.equal(count(out, fence.current), 1, `CP-ctx-067 ${fence.section}: CURRENT once`)
        out = out.replace(fence.current, () => fence.proposed)
    }
    if (file === "lib/prompts/system.md") {
        assert.equal(count(out, CP067_B2_LEGEND.current), 1, "CP-ctx-067 B2: CURRENT once")
        out = out.replace(CP067_B2_LEGEND.current, CP067_B2_LEGEND.proposed)
    }
    return out
}

const ALL_FLAGS: ToolFlags = {
    distill: true,
    compress: true,
    prune: true,
    contextAwareness: true,
    modeOptimize: true,
    protectedUserMessages: true,
    promotionEnabled: true,
    taskCompressAnchored: true,
}
const OPTIMIZE = renderSystemPrompt(ALL_FLAGS)
const CYCLIC = renderSystemPrompt({ ...ALL_FLAGS, modeOptimize: false })

interface Surface {
    /** The source without its provenance line: what the generator emits. */
    payload: string
    /** The generated constant the plugin imports. */
    generated: string
    /** What the agent receives: the system prompt rendered with every flag on, or the description. */
    delivered: string
}

function surfaceOf(file: string): Surface {
    switch (file) {
        case "lib/prompts/system.md":
            return { payload: payloadOf(file), generated: SYSTEM, delivered: OPTIMIZE }
        case "lib/prompts/mode-optimize.md":
            return { payload: payloadOf(file), generated: MODE_OPTIMIZE, delivered: OPTIMIZE }
        case "lib/prompts/execute-management.md":
            return {
                payload: payloadOf(file),
                generated: EXECUTE_MANAGEMENT,
                delivered: loadPrompt("execute-management-tool-spec"),
            }
        default:
            throw new Error(`no surface for ${file}`)
    }
}

/** Every capability view an agent's system prompt renders under, in both modes. */
function* capabilityViews(): Generator<ToolFlags> {
    for (const distill of [false, true])
        for (const compress of [false, true])
            for (const prune of [false, true]) {
                if (!distill && !compress && !prune) continue // no staging tool: no prompt renders
                for (const promotionEnabled of [false, true])
                    for (const taskCompressAnchored of [false, true])
                        for (const protectedUserMessages of [false, true])
                            for (const contextAwareness of [false, true])
                                for (const modeOptimize of [false, true])
                                    yield {
                                        distill,
                                        compress,
                                        prune,
                                        promotionEnabled,
                                        taskCompressAnchored,
                                        protectedUserMessages,
                                        contextAwareness,
                                        modeOptimize,
                                    }
            }
}

/** §8 T5's retired phrases. */
const RETIRED = [
    "recent changes cost less",
    "Early content anchors a stable foundation",
    "for it to proceed",
    "for the work to proceed",
    "work on the next task",
    "blocks current work",
]

describe("CP-ctx-066 T5 - the approved P1-P4 texts ship, and what they replace is gone", () => {
    it("the fences are the CP's nine, each changing its text in a source §5.1 names", () => {
        assert.deepEqual(
            CP066_FENCES.map((fence) => `${fence.section} ${fence.part} ${fence.file}`),
            [
                "3.1 P1 lib/prompts/system.md",
                "3.2 P2 lib/prompts/system.md",
                "3.3 P3 lib/prompts/system.md",
                "3.4 P3 lib/prompts/system.md",
                "3.5 P3 lib/prompts/mode-optimize.md",
                "3.6 P3 lib/prompts/system.md",
                "3.7 P3 lib/prompts/execute-management.md",
                "3.8 P3 lib/prompts/system.md",
                "3.9 P4 lib/prompts/system.md",
            ],
        )
        for (const fence of CP066_FENCES) {
            assert.ok(fence.current.length > 0, `§${fence.section} CURRENT is nonempty`)
            assert.ok(fence.proposed.length > 0, `§${fence.section} PROPOSED is nonempty`)
            assert.notEqual(fence.current, fence.proposed, `§${fence.section} changes its text`)
        }
    })

    it("each PROPOSED occurs exactly once in its source payload and in what the agent receives", () => {
        for (const fence of CP066_FENCES) {
            const { payload, generated, delivered } = surfaceOf(fence.file)
            assert.equal(generated, payload, `${fence.file}: the generated constant is the payload`)
            assert.equal(count(payload, fence.proposed), 1, `§${fence.section}: once in the source`)
            assert.equal(
                count(delivered, fence.proposed),
                1,
                `§${fence.section}: once as delivered`,
            )
        }
    })

    it("CALIBRATION: a one-space and a one-word confusable of each PROPOSED do not match", () => {
        for (const fence of CP066_FENCES) {
            const { payload, delivered } = surfaceOf(fence.file)
            const oneSpace = fence.proposed.replace(" ", () => "  ")
            const oneWord = fence.proposed.replace(/[A-Za-z]{4,}/, (word) => `${word}s`)
            assert.notEqual(oneSpace, fence.proposed)
            assert.notEqual(oneWord, fence.proposed)
            for (const text of [payload, delivered]) {
                assert.equal(count(text, oneSpace), 0, `§${fence.section}: a doubled space`)
                assert.equal(count(text, oneWord), 0, `§${fence.section}: a changed word`)
            }
        }
    })

    it("each CURRENT is gone; §3.8's survives only as its own PROPOSED's opening", () => {
        const extended: string[] = []
        for (const fence of CP066_FENCES) {
            const { payload, delivered } = surfaceOf(fence.file)
            const extends_ = fence.proposed.startsWith(fence.current)
            if (extends_) extended.push(fence.section)
            for (const [where, text] of [
                ["source", payload],
                ["delivered text", delivered],
            ] as const) {
                if (extends_) {
                    assert.equal(
                        count(text, fence.current),
                        1,
                        `§${fence.section}: once in ${where}`,
                    )
                    assert.equal(
                        text.indexOf(fence.current),
                        text.indexOf(fence.proposed),
                        `§${fence.section}: in ${where}, only as the PROPOSED's opening`,
                    )
                } else {
                    assert.equal(
                        count(text, fence.current),
                        0,
                        `§${fence.section}: gone from ${where}`,
                    )
                }
            }
        }
        assert.deepEqual(extended, ["3.8"], "only §3.8's PROPOSED extends its CURRENT")
    })

    it("each edited source is its text at the CP's base with its fences applied, and nothing else", () => {
        for (const file of [
            "lib/prompts/system.md",
            "lib/prompts/mode-optimize.md",
            "lib/prompts/execute-management.md",
        ]) {
            const shown = spawnSync("git", ["show", `${BASE}:${file}`], {
                cwd: ROOT,
                encoding: "utf8",
            })
            assert.equal(shown.status, 0, `git show ${BASE}:${file}: ${shown.stderr}`)
            const source = lf(shown.stdout)
            // The base's own provenance line, if any, gave way to §3.13's; the payload is the rest.
            let expected = source.startsWith("<!--")
                ? source.slice(source.indexOf("\n") + 1)
                : source
            for (const fence of CP066_FENCES.filter((candidate) => candidate.file === file)) {
                const at = `${file} §${fence.section}`
                assert.equal(
                    count(expected, fence.current),
                    1,
                    `${at}: its CURRENT is in the base once`,
                )
                expected = expected.replace(fence.current, () => fence.proposed)
            }
            // CP-ctx-067 Part A is a later approved edit: its system.md pairs apply after these.
            expected = layer067(expected, file)
            assert.equal(
                payloadOf(file),
                expected,
                `${file}: only the approved texts differ from the base`,
            )
        }
    })

    it("every capability view and both modes receive the shared texts; §3.5 only in optimize", () => {
        const shared = CP066_FENCES.filter((fence) => fence.file === "lib/prompts/system.md")
        const capacityEntry = cp066Fence("3.5").proposed
        let views = 0
        for (const flags of capabilityViews()) {
            const render = renderSystemPrompt(flags)
            const at = JSON.stringify(flags)
            for (const fence of shared) {
                assert.equal(count(render, fence.proposed), 1, `${at}: §${fence.section}`)
            }
            assert.equal(count(render, capacityEntry), flags.modeOptimize ? 1 : 0, `${at}: §3.5`)
            views++
        }
        // 7 staging-tool subsets x promotion x Task anchoring x user protection x awareness x mode
        assert.equal(views, 224)
    })

    it("the retired phrases are gone from every prompt source and both mode renders", () => {
        const currents = CP066_FENCES.map((fence) => fence.current).join("\n")
        for (const phrase of RETIRED) {
            assert.ok(
                currents.includes(phrase),
                `CALIBRATION: "${phrase}" is quoted from a CURRENT`,
            )
        }
        const surfaces: Array<[string, string]> = [
            ...readdirSync(join(ROOT, "lib", "prompts"))
                .filter((file) => file.endsWith(".md"))
                .map((file): [string, string] => [file, read(`lib/prompts/${file}`)]),
            ["optimize render", OPTIMIZE],
            ["cyclic render", CYCLIC],
        ]
        const names = surfaces.map(([name]) => name)
        for (const name of ["system.md", "mode-optimize.md", "execute-management.md"]) {
            assert.ok(names.includes(name), `CALIBRATION: the sources include ${name}`)
        }
        for (const render of [OPTIMIZE, CYCLIC]) {
            assert.ok(render.includes(cp066Fence("3.1").proposed), "CALIBRATION: a render is real")
        }
        for (const phrase of RETIRED) {
            for (const [name, text] of surfaces) {
                assert.ok(
                    !text.toLowerCase().includes(phrase.toLowerCase()),
                    `${name} no longer says "${phrase}"`,
                )
            }
        }
    })

    it("mode-cyclic.md is unchanged, and its adequacy sentence carries the standard §3.5 and §3.7 call", () => {
        const base = spawnSync("git", ["show", `${BASE}:lib/prompts/mode-cyclic.md`], {
            cwd: ROOT,
            encoding: "utf8",
        })
        assert.equal(base.status, 0, `git show ${BASE}: ${base.stderr}`)
        const baseText = lf(base.stdout)
        // CP-ctx-091 C6 is the only later edit: its provenance line and its two phrases.
        const [line1, ...rest] = read("lib/prompts/mode-cyclic.md").split("\n")
        assert.match(line1, CP091_PROVENANCE, "mode-cyclic.md: line 1 is CP-ctx-091's provenance")
        assert.equal(
            beforeCp091(rest.join("\n")),
            baseText,
            "byte-identical to the CP's base before CP-ctx-091",
        )
        const sentence = baseText.split("\n")[6]
        assert.ok(
            sentence.startsWith("Plan and queue your management within a single turn."),
            "CALIBRATION: line 7 is the cyclic mode's adequacy sentence",
        )
        assert.equal(count(CYCLIC, sentence), 1, "the cyclic render carries it once")
        assert.equal(count(OPTIMIZE, sentence), 0, "the optimize render does not")
        for (const [where, text] of [
            ["mode-cyclic.md:7", sentence],
            ["§3.5", cp066Fence("3.5").proposed],
            ["§3.7", cp066Fence("3.7").proposed],
        ]) {
            assert.ok(text.includes("to keep working effectively"), `${where} asks for it`)
        }
    })

    it("§3.13: the three edited sources carry one latest provenance line (CP-ctx-067's on system.md), and nothing that loads does", () => {
        for (const file of [
            "lib/prompts/system.md",
            "lib/prompts/mode-optimize.md",
            "lib/prompts/execute-management.md",
        ]) {
            payloadOf(file)
        }
        assert.equal(
            count(read("lib/prompts/mode-cyclic.md"), "<!--"),
            1,
            "mode-cyclic.md has only CP-ctx-091's",
        )
        const loaded: Array<[string, string]> = [
            ["SYSTEM", SYSTEM],
            ["MODE_OPTIMIZE", MODE_OPTIMIZE],
            ["EXECUTE_MANAGEMENT", EXECUTE_MANAGEMENT],
            ["execute-management-tool-spec", loadPrompt("execute-management-tool-spec")],
            ["optimize render", OPTIMIZE],
            ["cyclic render", CYCLIC],
        ]
        for (const [name, text] of loaded) {
            assert.ok(!text.includes("Edited by"), `${name} carries no provenance`)
            assert.ok(!text.includes("<!--"), `${name} carries no comment`)
        }
    })
})
