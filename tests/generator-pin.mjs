/**
 * The generator half of the historical-producer overlays' codegen guard, single-homed so that
 * `cp054-source-overlay.mjs` and `cp058-bound-v6-overlay.mjs` admit exactly the same generators.
 *
 * WHY THE GENERATOR IS PINNED AT ALL. Those overlays serve every tracked `lib/**` module from Git
 * at their pin, but `_codegen` is untracked and loads from HEAD. That is sound only while HEAD's
 * generator cannot change generated module SHAPE, so each overlay refuses a generator that differs
 * from its pin.
 *
 * THE ONE ADMITTED DELTA - CP-ctx-062 G01, its warrant re-established rather than assumed. G01
 * strips standalone HTML-comment lines (source provenance) from each prompt's Markdown at the read
 * (`generate-prompts.ts:52`), before escaping. It cannot change module shape: the export names, the
 * template-literal form, the generated-origin header and the archive-reader module all come from
 * lines it does not touch. Its only effect on a generated value is the removal of those comment
 * lines, and prompt text is the class `cp054-source-overlay.mjs` already documents as inert for
 * these producers. Evidence: annotated and unannotated sources generate byte-identical payloads
 * through the real generator (`prompt-optimization-contract.test.ts`), and the archive-reader
 * output was byte-identical before and after G01 (CP-ctx-062 T-BUILD, 2026-09-23).
 *
 * The admission is EXACT: the working-tree generator must equal the pin's, or the pin's with
 * precisely the G01 line substituted once. Any other generator edit still refuses.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

export const GENERATOR = "scripts/generate-prompts.ts"

/** CP-ctx-062 §3.5 G01, CURRENT and PROPOSED, byte-exact. */
export const G01_CURRENT = String.raw`    const content = readFileSync(mdPath, "utf-8")`
export const G01_PROPOSED = String.raw`    const content = readFileSync(mdPath, "utf-8").replace(/^[ \t]*<!--(?:(?!-->)[\s\S])*-->[ \t]*(?:\r?\n|$)/gm, "")`

const lf = (text) => text.replaceAll("\r\n", "\n")

/** Pure admission rule: the pinned generator, or the pinned generator plus exactly G01. */
export function admitsGenerator(pinned, current) {
    const p = lf(pinned)
    const c = lf(current)
    if (c === p) return true
    if (p.split(G01_CURRENT).length !== 2) return false
    return p.replace(G01_CURRENT, () => G01_PROPOSED) === c
}

/** True when the working-tree generator is NOT admitted against `version`. */
export function generatorDrift(root, version) {
    const pinned = execFileSync("git", ["show", `${version}:${GENERATOR}`], {
        cwd: root,
        encoding: "utf8",
    })
    const current = readFileSync(join(root, GENERATOR), "utf8")
    return !admitsGenerator(pinned, current)
}
