/**
 * CP-ctx-070 — the C1-C3 prompt contract (CP §3.1-§3.3; §7 C).
 *
 * THE FENCES ARE THE CP'S. `cp070-prompt-fences.ts` holds §3.1-§3.3's CURRENT and PROPOSED texts,
 * extracted programmatically from the CP (Revision 3, outer 828966b); nothing here retypes approved
 * text. The user approved them (DD-1 (a), DD-2 (b), DD-3 omit), so a failure here means the shipped
 * prompt and the approved text have parted: change a shipped string through a CP that changes its
 * fence.
 *
 * What this pins:
 *   - C1 and C2 change the optimize mode body only; C3 changes the shared cost beat for optimize and
 *     cyclic only, through the existing `<mode-compact>`/`<mode-standard>` markers;
 *   - the compact render is BYTE-IDENTICAL to the CP's base in every capability view (DD-2 (b)),
 *     proved through a reconstruction path calibrated against the shipped renderer;
 *   - `beforeCp070` inverts exactly this layer, which the historical CP-062/065/066/067 gates use.
 * Not proven here: how agents read the text (CP §7 A/B: replay and field census).
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { processConditionals, renderSystemPrompt, type ToolFlags } from "../lib/prompts/index.js"
import { SYSTEM } from "../lib/prompts/_codegen/system.generated.js"
import { MODE_OPTIMIZE } from "../lib/prompts/_codegen/mode-optimize.generated.js"
import { MODE_CYCLIC } from "../lib/prompts/_codegen/mode-cyclic.generated.js"
import { MODE_COMPACT } from "../lib/prompts/_codegen/mode-compact.generated.js"
import { ASSESSMENT_CHECKPOINT_PROTOCOL } from "../lib/prompts/_codegen/assessment-checkpoint-protocol.generated.js"
import { beforeCp073 } from "./cp073-prompt-fences.js"
import { beforeCp091, CP091_PROVENANCE } from "./cp091-prompt-fences.js"
import { CP090_R8_PROVENANCE } from "./cp090-r8-prompt-fences.js"
import {
    CP070_C1_DELETED_SENTENCE,
    CP070_C2_ADDED_SENTENCE,
    CP070_C3_COMPACT_SENTENCE,
    CP070_C3_STANDARD_SENTENCE,
    CP070_FENCES,
    beforeCp070,
    cp070Fence,
} from "./cp070-prompt-fences.js"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
/** The CP's source basis: canonical code 61aa993 (prompt sources unchanged through HEAD 8358f79). */
const BASE = "61aa993"

const lf = (text: string): string => text.replaceAll("\r\n", "\n")
const read = (rel: string): string => lf(readFileSync(join(ROOT, rel), "utf8"))
function atBase(rel: string): string {
    const shown = spawnSync("git", ["show", `${BASE}:${rel}`], { cwd: ROOT, encoding: "utf8" })
    assert.equal(shown.status, 0, `git show ${BASE}:${rel}: ${shown.stderr}`)
    return lf(shown.stdout)
}
/** A prompt source without its leading provenance comment: the payload the generator emits. */
const payload = (source: string): string => source.replace(/^<!--[^\n]*-->\n/, "")
/** CP-ctx-091 later edited all four mode/system sources; these contracts read them as CP-ctx-070 left them. */
const asCp070Left = (text: string): string => beforeCp091(text)

/** Non-overlapping occurrences of a non-empty needle. */
function count(haystack: string, needle: string): number {
    assert.ok(needle.length > 0, "count() needs a non-empty needle")
    return haystack.split(needle).length - 1
}

const PROVENANCE_070 =
    /^<!-- Edited by: Principal-Opus \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2} \u2014 CP-ctx-070 [^\n]* -->$/
const EDITED = ["lib/prompts/mode-optimize.md", "lib/prompts/system.md"] as const
const UNCHANGED = [
    "lib/prompts/mode-compact.md",
    "lib/prompts/mode-cyclic.md",
    "lib/prompts/assessment-checkpoint-protocol.md",
] as const

const GENERATED: Record<string, string> = {
    "lib/prompts/system.md": SYSTEM,
    "lib/prompts/mode-optimize.md": MODE_OPTIMIZE,
    "lib/prompts/mode-cyclic.md": MODE_CYCLIC,
    "lib/prompts/mode-compact.md": MODE_COMPACT,
    "lib/prompts/assessment-checkpoint-protocol.md": ASSESSMENT_CHECKPOINT_PROTOCOL,
}

type Mode = "optimize" | "cyclic" | "compact"
const modeOf = (flags: ToolFlags): Mode =>
    flags.modeCompact ? "compact" : flags.modeOptimize ? "optimize" : "cyclic"

/** Every capability view an agent's system prompt renders under, in all three modes. */
function* capabilityViews(): Generator<ToolFlags> {
    for (const distill of [false, true])
        for (const compress of [false, true])
            for (const prune of [false, true]) {
                if (!distill && !compress && !prune) continue // no staging tool: no prompt renders
                for (const promotionEnabled of [false, true])
                    for (const taskCompressAnchored of [false, true])
                        for (const protectedUserMessages of [false, true])
                            for (const contextAwareness of [false, true])
                                for (const noticeHistory of [false, true])
                                    for (const mode of ["optimize", "cyclic", "compact"] as const)
                                        yield {
                                            distill,
                                            compress,
                                            prune,
                                            promotionEnabled,
                                            taskCompressAnchored,
                                            protectedUserMessages,
                                            contextAwareness,
                                            noticeHistory,
                                            storedNotices: noticeHistory,
                                            modeOptimize: mode === "optimize",
                                            modeCompact: mode === "compact",
                                        }
            }
}

/** The renderer's composition, reproduced over chosen sources (calibrated below against it). */
function reconstruct(flags: ToolFlags, sources: (rel: string) => string): string {
    const mode = modeOf(flags)
    const body = payload(sources(`lib/prompts/mode-${mode}.md`)).replace(
        "{{assessment-checkpoint-protocol}}",
        payload(sources("lib/prompts/assessment-checkpoint-protocol.md")).trim(),
    )
    return processConditionals(payload(sources("lib/prompts/system.md")), flags) + "\n\n" + body.trim()
}

describe("CP-ctx-070 — the approved C1-C3 texts ship, and compact is untouched", () => {
    it("the fences are the CP's three, each the edit its section names", () => {
        assert.deepEqual(
            CP070_FENCES.map((fence) => `${fence.section} ${fence.part} ${fence.file}`),
            [
                "3.1 C1 lib/prompts/mode-optimize.md",
                "3.2 C2 lib/prompts/mode-optimize.md",
                "3.3 C3 lib/prompts/system.md",
            ],
        )
        const c1 = cp070Fence("3.1")
        assert.equal(count(c1.current, CP070_C1_DELETED_SENTENCE), 1, "C1 CURRENT holds the sentence")
        assert.equal(c1.current.replace(`${CP070_C1_DELETED_SENTENCE} `, ""), c1.proposed, "C1 only deletes it")
        const c2 = cp070Fence("3.2")
        assert.equal(c2.proposed, `${CP070_C2_ADDED_SENTENCE} ${c2.current}`, "C2 only prepends one sentence")
        assert.ok(CP070_C2_ADDED_SENTENCE.startsWith("Whenever you manage, prepare your whole working model:"))
        assert.ok(CP070_C2_ADDED_SENTENCE.endsWith("passes the convergence test."))
        const c3 = cp070Fence("3.3")
        assert.equal(count(c3.current, CP070_C3_COMPACT_SENTENCE), 1, "C3's compact variant is the old sentence")
        assert.equal(
            c3.current.replace(
                CP070_C3_COMPACT_SENTENCE,
                `<mode-compact>${CP070_C3_COMPACT_SENTENCE}</mode-compact><mode-standard>${CP070_C3_STANDARD_SENTENCE}</mode-standard>`,
            ),
            c3.proposed,
            "C3 only wraps the old sentence and adds the standard variant",
        )
    })

    it("each edited source carries its latest provenance line, and its actual payload is the generated constant", () => {
        for (const rel of EDITED) {
            const source = read(rel)
            const latest = rel === "lib/prompts/system.md" ? CP090_R8_PROVENANCE : CP091_PROVENANCE
            assert.match(source.slice(0, source.indexOf("\n")), latest, `${rel}: line 1 (latest-only)`)
            assert.equal(count(source, "<!--"), 1, `${rel}: one comment only - latest-only provenance`)
        }
        for (const rel of [...EDITED, ...UNCHANGED]) {
            assert.equal(lf(GENERATED[rel]), payload(read(rel)), `${rel}: generated constant is the payload`)
        }
    })

    it("each PROPOSED occurs once in its source; each CURRENT is gone, except C2's as its PROPOSED's tail", () => {
        for (const fence of CP070_FENCES) {
            const text = asCp070Left(payload(read(fence.file)))
            assert.equal(count(text, fence.proposed), 1, `§${fence.section}: PROPOSED once`)
            if (fence.section === "3.2") {
                assert.equal(count(text, fence.current), 1, "§3.2: CURRENT once")
                assert.equal(
                    text.indexOf(fence.current),
                    text.indexOf(fence.proposed) + CP070_C2_ADDED_SENTENCE.length + 1,
                    "§3.2: CURRENT only as the PROPOSED's tail",
                )
            } else {
                assert.equal(count(text, fence.current), 0, `§${fence.section}: CURRENT gone`)
            }
        }
    })

    it("CALIBRATION: a one-space and a one-word confusable of each PROPOSED do not match", () => {
        for (const fence of CP070_FENCES) {
            const text = asCp070Left(payload(read(fence.file)))
            const oneSpace = fence.proposed.replace(" ", () => "  ")
            const oneWord = fence.proposed.replace(/[A-Za-z]{4,}/, (word) => `${word}s`)
            assert.notEqual(oneSpace, fence.proposed)
            assert.notEqual(oneWord, fence.proposed)
            assert.equal(count(text, oneSpace), 0, `§${fence.section}: a doubled space`)
            assert.equal(count(text, oneWord), 0, `§${fence.section}: a changed word`)
        }
    })

    it("each edited source is its base text with its fences applied, and nothing else; the rest are byte-identical", () => {
        for (const rel of EDITED) {
            let expected = payload(atBase(rel))
            for (const fence of CP070_FENCES.filter((candidate) => candidate.file === rel)) {
                assert.equal(count(expected, fence.current), 1, `${rel} §${fence.section}: CURRENT in the base once`)
                expected = expected.replace(fence.current, () => fence.proposed)
            }
            assert.equal(beforeCp073(payload(read(rel))), expected,
                `${rel}: only the approved texts differ from the base before the pinned CP073 layer`)
        }
        for (const rel of UNCHANGED) {
            assert.equal(asCp070Left(payload(read(rel))), payload(atBase(rel)), `${rel}: byte-identical to the base before CP-ctx-091`)
        }
    })

    it("every capability view: C1 gone in all modes, C2 only in optimize, C3's standard sentence in optimize and cyclic", () => {
        let views = 0
        for (const flags of capabilityViews()) {
            const render = asCp070Left(renderSystemPrompt(flags))
            const mode = modeOf(flags)
            const at = `${mode} ${JSON.stringify(flags)}`
            assert.equal(count(render, CP070_C1_DELETED_SENTENCE), 0, `${at}: C1`)
            assert.equal(count(render, CP070_C2_ADDED_SENTENCE), mode === "optimize" ? 1 : 0, `${at}: C2`)
            assert.equal(count(render, CP070_C3_STANDARD_SENTENCE), mode === "compact" ? 0 : 1, `${at}: C3 standard`)
            assert.equal(count(render, CP070_C3_COMPACT_SENTENCE), mode === "compact" ? 1 : 0, `${at}: C3 compact`)
            assert.ok(!render.includes("<mode-"), `${at}: no marker survives rendering`)
            views++
        }
        // 7 staging-tool subsets x promotion x Task anchoring x user protection x awareness x notices x 3 modes
        assert.equal(views, 7 * 2 * 2 * 2 * 2 * 2 * 3)
    })

    it("DD-2 (b): the compact render is byte-identical to the base in every view; optimize and cyclic are not", () => {
        let compactViews = 0
        for (const flags of capabilityViews()) {
            const shipped = renderSystemPrompt(flags)
            // CALIBRATION (positive): the reconstruction path reproduces the shipped renderer exactly.
            assert.equal(reconstruct(flags, read), shipped, `${JSON.stringify(flags)}: reconstruction calibrated`)
            const base = reconstruct(flags, atBaseCached)
            if (modeOf(flags) === "compact") {
                // Later CPs' exact edits (CP-ctx-080's R-20 wording reaches compact) are inverted first.
                assert.equal(beforeCp073(shipped), base, `${JSON.stringify(flags)}: compact unchanged`)
                compactViews++
            } else {
                // CALIBRATION (negative): the same instrument sees the change where it exists.
                assert.notEqual(shipped, base, `${JSON.stringify(flags)}: ${modeOf(flags)} changed`)
            }
        }
        assert.equal(compactViews, 7 * 2 * 2 * 2 * 2 * 2)
    })

    it("beforeCp070 inverts exactly this layer, on sources and on renders; compact renders are a no-op", () => {
        for (const rel of EDITED) {
            assert.equal(beforeCp070(payload(read(rel))), payload(atBase(rel)), `${rel}: inverted to the base`)
        }
        for (const flags of capabilityViews()) {
            const shipped = renderSystemPrompt(flags)
            assert.equal(beforeCp070(shipped), reconstruct(flags, atBaseCached), `${JSON.stringify(flags)}: render inverted`)
        }
    })
})

const baseCache = new Map<string, string>()
function atBaseCached(rel: string): string {
    let text = baseCache.get(rel)
    if (text === undefined) {
        text = atBase(rel)
        baseCache.set(rel, text)
    }
    return text
}
