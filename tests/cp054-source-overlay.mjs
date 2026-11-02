/** Opt-in TEST-ONLY source overlays. Never writes source, changes config, or installs code.
 * v6 runs the actual pinned Git producer in a child; mutations are in-memory restoring controls.
 * A named overlay must hit its exact selector or the process fails, never silently goes green.
 */
import { registerHooks } from "node:module"
import { readFileSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import { relative, resolve } from "node:path"
import { execFileSync } from "node:child_process"
import ts from "typescript"
import { GENERATOR, generatorDrift } from "./generator-pin.mjs"

const mode = process.env.CP054_TEST_OVERLAY
const root = fileURLToPath(new URL("../", import.meta.url))
const version = "a69608d2a80152a20810079a74a2218d81dd64d6"
const historicalPaths = mode === "v6"
    ? new Set(execFileSync("git", ["ls-tree", "-r", "--name-only", version, "--", "lib"], {
        cwd: root, encoding: "utf8",
    }).split(/\r?\n/).filter(Boolean))
    : null
const newAtPin = new Set()
const targets = {
    "compound-death": ["lib/state/output-authority-candidate-render.ts",
        "if (!survives(revision.commit)) continue",
        'if (revision.source !== "compress-induced" && !survives(revision.commit)) continue'],
    "preserve-precondition": ["lib/state/staged-queue.ts",
        "if (!resolution.resolved) {\n                throw new PreserveApplicationError(",
        "if (false && !resolution.resolved) {\n                throw new PreserveApplicationError("],
}
if (!mode || (mode !== "v6" && !Object.hasOwn(targets, mode))) throw Error("An explicit known CP054_TEST_OVERLAY is required")
// Generated modules are untracked, so they load from HEAD while every tracked lib/** module comes
// from Git at `version`. What must hold is that HEAD's _codegen cannot change what this producer
// measures. Two different things establish that, and they are pinned differently.
//
// PINNED below: the generator. A change can alter prompt _codegen's module SHAPE rather than only
// strings. Reader-template drift is checked at actual dependency load (CP-ctx-079), not up front.
//
// NOT PINNED: lib/prompts. Prompt text reaches a v6 run only as _codegen string content, and is
// demonstrably inert for this producer. Evidence (CP-ctx-047 Block 11, 2026-09-10): with those
// prompt edits applied, all five shapes - removed, held, message, compound-degraded, compound-exact
// - produced byte-identical output modulo three per-run volatile fields (the proof session id and
// two timestamps), on an instrument shown sound in BOTH directions per shape: a seeded one-character
// difference was detected, and two same-input runs compared equal. lib/prompts/index.ts is no
// exception - it is tracked under lib/, so it loads from Git at `version` whatever HEAD holds.
// Pinning prompt text blocked every legitimate prompt change to buy a property it does not have.
//
// The generator is pinned through `generator-pin.mjs`, which admits exactly one re-warranted delta
// (CP-ctx-062 G01 - standalone source-provenance comment lines stripped at the Markdown read) and
// refuses every other generator edit.
//
// CP-ctx-071 correctly identified the reader's real template inputs. These producers do not load
// that generated reader. Refuse if that dependency is ever introduced while its templates drift,
// rather than freezing unrelated template content before any producer can run.
const PINNED_CODEGEN_INPUTS = [GENERATOR]
let readerDrift = false
if (mode === "v6") {
    try {
        execFileSync("git", ["diff", "--quiet", version, "--", "scripts/templates/archive-reader"], { cwd: root })
    } catch {
        readerDrift = true
    }
    if (generatorDrift(root, version)) {
        throw Error(
            `CP054 v6 overlay: ${PINNED_CODEGEN_INPUTS.join(", ")} differ from pinned source commit ` +
            `${version.slice(0, 10)}. Untracked _codegen loads from HEAD, so a changed generator can ` +
            `make this run reproduce something other than historical v6 behaviour. Prompt text under ` +
            `lib/prompts is deliberately NOT pinned (proven inert - see the note above). Revert the ` +
            `generator change, or re-establish the warrant before repinning.`,
        )
    }
}
let hits = 0
registerHooks({
    // R47 deletes current host modules. The independent old producer still resolves its
    // own pinned paths; no on-disk compatibility runtime or current-source fallback.
    resolve(specifier, context, nextResolve) {
        if (mode !== "v6" || !specifier.startsWith(".") || !context.parentURL?.startsWith("file:")) {
            return nextResolve(specifier, context)
        }
        const path = fileURLToPath(new URL(specifier, context.parentURL))
        const rel = relative(root, path).replaceAll("\\", "/").replace(/\.js$/, ".ts")
        const historical = rel.endsWith(".ts") ? rel : `${rel}.ts`
        if (historicalPaths.has(historical)) {
            return { url: pathToFileURL(resolve(root, historical)).href, shortCircuit: true }
        }
        return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
        if (!url.startsWith("file:")) return nextLoad(url, context)
        const path = fileURLToPath(url)
        const rel = relative(root, path).replaceAll("\\", "/")
        if (!rel.startsWith("lib/") || !rel.endsWith(".ts")) return nextLoad(url, context)
        if (mode === "v6" && readerDrift && rel === "lib/log-maintenance/_codegen/reader.generated.ts") {
            throw Error("CP054 v6 overlay refused drifted reader dependency; re-establish the producer's dependency warrant")
        }
        if (mode === "v6" && rel.includes("/_codegen/")) return nextLoad(url, context)
        if (mode !== "v6" && rel !== targets[mode][0]) return nextLoad(url, context)
        // A path the pin never had cannot be produced from Git, so it is recorded and allowed to
        // load from HEAD — but that pass-through is NOT an endorsement. The v6 producer must
        // reproduce ONLY historical bytes, and the exit handler below FAILS the run (exit 91) if
        // this set is non-empty. Deferring the failure to exit is deliberate: it lets one run name
        // every offending path at once instead of aborting on the first. An explicit tree
        // inventory distinguishes absence from a failed `git show`; no producer path silently
        // falls back to current source.
        if (mode === "v6" && !historicalPaths.has(rel)) {
            newAtPin.add(rel)
            return nextLoad(url, context)
        }
        let source = mode === "v6"
            ? execFileSync("git", ["show", `${version}:${rel}`], { cwd: resolve(root), encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
            : readFileSync(path, "utf8")
        if (mode !== "v6") {
            source = source.replaceAll("\r\n", "\n")
            const [, needle, replacement] = targets[mode]
            if (source.split(needle).length !== 2) throw Error(`Mutation ${mode} must select exactly one source site`)
            source = source.replace(needle, replacement)
        }
        hits++
        return { format: "module", shortCircuit: true, source: ts.transpileModule(source, {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, esModuleInterop: true },
            fileName: path,
        }).outputText }
    },
})
process.on("exit", () => {
    if (!hits) { process.stderr.write(`CP054 overlay ${mode} never loaded its target\n`); process.exitCode = 90 }
    else if (mode === "v6" && newAtPin.size > 0) {
        // The v6 producer must reproduce ONLY historical bytes; a path landing in `newAtPin` means
        // the tree inventory check at load() let something the pin never had silently pass through.
        // Fail loudly and name every offending path rather than printing a count a reader could miss.
        process.stderr.write(
            `CP054 overlay v6: ${newAtPin.size} module(s) unexpectedly new-at-pin: ${[...newAtPin].join(", ")}\n`,
        )
        process.exitCode = 91
    }
    else process.stderr.write(`CP054 overlay ${mode}: ${hits} source module(s), ${newAtPin.size} new-at-pin module(s), no on-disk changes\n`)
})
