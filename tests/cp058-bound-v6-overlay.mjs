/**
 * CP-ctx-058 L6c — TEST-ONLY whole-tree source overlay pinned at the PRE-L6b build.
 *
 * WHY AN OVERLAY RATHER THAN A BUNDLE OR A CHECKOUT. §5.6 population (e) needs a sidecar whose
 * compression records were minted by the OLD bind, under the `BOUND_V6` domain tag, so that this
 * build's reader can be shown admitting them unchanged. The plan offered two routes: bundle
 * `bind.ts` + `staged-queue.ts` + `persistence.ts` from Git objects, or run a detached `aa4b993`
 * checkout with its own `node_modules`.
 *
 * The bundle route is UNSOUND here, and that was measured rather than assumed: `git diff --name-only
 * aa4b993..HEAD -- lib` lists TWENTY modules, `bind.ts`, `fingerprints.ts`, `staged-queue.ts`,
 * `context-count.ts`, `ordinary-accounting.ts` and `post-management-baseline.ts` among them. A
 * three-module bundle would have loaded the other seventeen from HEAD and silently mixed two builds
 * inside one measurement — the exact failure mode that makes a green result meaningless.
 *
 * This overlay serves EVERY tracked `lib/**.ts` from Git at the pin, in ONE module realm, so there
 * is no cross-realm identity hazard and no module that quietly comes from HEAD. It is the
 * instrument `cp054-source-overlay.mjs` already established for this project against a much older
 * pin; this file is that technique re-pinned, with the mutation modes dropped because this
 * population needs only the whole-tree arm.
 *
 * NEVER writes source, changes config, or installs code.
 */
import { registerHooks } from "node:module"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { relative, resolve } from "node:path"
import ts from "typescript"

/** L5's landed tip — the last commit before L6a/L6b removed the twin and moved the bound domain. */
const version = "aa4b993957c07a62a20b4212595a21808f4e6a87"
const root = fileURLToPath(new URL("../", import.meta.url))

if (process.env.CP058_BOUND_V6_OVERLAY !== "1") {
    throw Error("CP058_BOUND_V6_OVERLAY=1 is required — this overlay is never implicit")
}

/**
 * An explicit tree inventory, so ABSENCE is distinguishable from a failed `git show`.
 *
 * Without it a path the pin never had would fall through to HEAD and the run would still look
 * clean. The exit-91 handler below turns that into a loud failure instead.
 */
const historicalPaths = new Set(
    execFileSync("git", ["ls-tree", "-r", "--name-only", version, "--", "lib"], {
        cwd: root,
        encoding: "utf8",
    })
        .split(/\r?\n/)
        .filter(Boolean),
)

/**
 * Generated `_codegen` modules are untracked, so they load from HEAD whatever the pin holds.
 * That is only safe while the GENERATOR is identical at the pin — a generator change can alter
 * module SHAPE rather than only string content. Measured clean for this pin
 * (`git diff --stat aa4b993..HEAD -- scripts/generate-prompts.ts lib/log-maintenance` is empty),
 * and re-checked here so a later generator edit cannot silently invalidate this producer.
 */
const PINNED_CODEGEN_INPUTS = ["scripts/generate-prompts.ts", "lib/log-maintenance"]
try {
    execFileSync("git", ["diff", "--quiet", version, "--", ...PINNED_CODEGEN_INPUTS], { cwd: root })
} catch {
    throw Error(
        `CP058 bound-v6 overlay: ${PINNED_CODEGEN_INPUTS.join(", ")} differ from the pinned commit ` +
            `${version.slice(0, 10)}. Untracked _codegen loads from HEAD, so a changed generator can make ` +
            `this producer reproduce something other than pre-L6b behaviour. Revert the generator change, ` +
            `or re-establish the warrant before repinning.`,
    )
}

let hits = 0
const newAtPin = new Set()
registerHooks({
    load(url, context, nextLoad) {
        if (!url.startsWith("file:")) return nextLoad(url, context)
        const path = fileURLToPath(url)
        const rel = relative(root, path).replaceAll("\\", "/")
        if (!rel.startsWith("lib/") || !rel.endsWith(".ts")) return nextLoad(url, context)
        if (rel.includes("/_codegen/")) return nextLoad(url, context)
        if (!historicalPaths.has(rel)) {
            newAtPin.add(rel)
            return nextLoad(url, context)
        }
        const source = execFileSync("git", ["show", `${version}:${rel}`], {
            cwd: resolve(root),
            encoding: "utf8",
            maxBuffer: 8 * 1024 * 1024,
        })
        hits++
        return {
            format: "module",
            shortCircuit: true,
            source: ts.transpileModule(source, {
                compilerOptions: {
                    target: ts.ScriptTarget.ES2022,
                    module: ts.ModuleKind.ESNext,
                    esModuleInterop: true,
                },
                fileName: path,
            }).outputText,
        }
    },
})

process.on("exit", () => {
    if (!hits) {
        process.stderr.write("CP058 bound-v6 overlay never loaded a pinned module\n")
        process.exitCode = 90
    } else if (newAtPin.size > 0) {
        process.stderr.write(
            `CP058 bound-v6 overlay: ${newAtPin.size} module(s) unexpectedly new-at-pin: ${[...newAtPin].join(", ")}\n`,
        )
        process.exitCode = 91
    } else {
        process.stderr.write(
            `CP058 bound-v6 overlay: ${hits} pinned source module(s), 0 new-at-pin, no on-disk changes\n`,
        )
    }
})
