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
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath, pathToFileURL } from "node:url"
import { join, relative, resolve } from "node:path"
import ts from "typescript"
import { GENERATOR, generatorDrift } from "./generator-pin.mjs"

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
 *
 * The generator is pinned through `generator-pin.mjs`, which admits exactly one re-warranted delta
 * (CP-ctx-062 G01 - standalone source-provenance comment lines stripped at the Markdown read) and
 * refuses every other generator edit.
 *
 * CP-ctx-079 moves the reader-template guard to its actual dependency load: these producers do not
 * load the generated reader, so unrelated text edits must not block them. A newly introduced reader
 * dependency still refuses under drift. The generator admission and source/data pins stay unchanged.
 */
const PINNED_CODEGEN_INPUTS = [GENERATOR]
let readerDrift = false
try {
    execFileSync("git", ["diff", "--quiet", version, "--", "scripts/templates/archive-reader"], { cwd: root })
} catch {
    readerDrift = true
}
if (generatorDrift(root, version)) {
    throw Error(
        `CP058 bound-v6 overlay: ${PINNED_CODEGEN_INPUTS.join(", ")} differ from the pinned commit ` +
            `${version.slice(0, 10)}. Untracked _codegen loads from HEAD, so a changed generator can make ` +
            `this producer reproduce something other than pre-L6b behaviour. Revert the generator change, ` +
            `or re-establish the warrant before repinning.`,
    )
}

/**
 * NON-MODULE DATA that pinned modules READ FROM DISK — served from Git at the pin, like source.
 *
 * WHY THIS EXISTS, and why it is NOT a drift check like `PINNED_CODEGEN_INPUTS`. The `load` hook can
 * only serve MODULES. `qualified-inventory.ts` reads its inventory with `readFileSync`, so at the pin
 * it read the PIN's JSON — but under this overlay it would read the WORKING TREE's, and those are
 * different documents the moment the trust root's schema moves. A pinned producer reading unpinned
 * data is a chimera: neither build.
 *
 * That is not drift to detect and refuse; it is data this overlay must SERVE. So these bytes come
 * from Git at the pin exactly as every module above does, and no `git diff` guard is wanted — the
 * working tree is deliberately free to move. That is the difference from `PINNED_CODEGEN_INPUTS`,
 * which guards untracked generated modules this overlay CANNOT serve.
 *
 * ⚠ MEASURED CONSEQUENCE OF NOT DOING THIS (CP-ctx-058 L8a). With the tree at inventory schema v2,
 * the pinned reader threw `schemaVersion must be "…-v1", got "…-v2"` at module scope — AFTER the
 * overlay had already reported 80 pinned modules and 0 new-at-pin. The producer exited 1 and all four
 * `produce(true)` leaves failed. The overlay was sound only while this file happened to be unchanged
 * since the pin, and nothing said so. Note the label could not have saved it either: a pinned v1
 * reader throws on an unknown asset kind regardless of the version string.
 */
const PINNED_DATA_INPUTS = [
    {
        data: "lib/accounting/qualified-inventory.json",
        module: "lib/accounting/qualified-inventory.ts",
        /**
         * The exact expression the pinned module builds its path with, substituted for one naming
         * the materialized pinned bytes. Asserted to occur EXACTLY ONCE in the pinned source: if a
         * future re-pin changes how that module locates its inventory, this fails closed rather than
         * silently redirecting one of several reads and leaving the rest on the working tree.
         */
        expression: "new URL(`./${INVENTORY_FILE}`, import.meta.url)",
    },
]

/** Materialized under the overlay's own temp root; retained on explicit evidence runs. Never in the tree. */
const dataRoot = mkdtempSync(join(tmpdir(), "cp058-bound-v6-data-"))
const pinnedData = new Map()
for (const input of PINNED_DATA_INPUTS) {
    const bytes = execFileSync("git", ["show", `${version}:${input.data}`], {
        cwd: resolve(root),
        maxBuffer: 8 * 1024 * 1024,
    })
    const target = join(dataRoot, input.data.replaceAll("/", "__"))
    writeFileSync(target, bytes)
    pinnedData.set(input.module, {
        data: input.data,
        expression: input.expression,
        replacement: `new URL(${JSON.stringify(pathToFileURL(target).href)})`,
    })
}

let hits = 0
const newAtPin = new Set()
/** Which data-bearing modules actually loaded, so an unserved substitution fails loudly at exit. */
const dataServed = new Set()
registerHooks({
    // Resolve only inventory-proven historical modules, including host helpers retired from
    // this checkout. The load hook below still supplies every byte from the original pin.
    resolve(specifier, context, nextResolve) {
        if (!specifier.startsWith(".") || !context.parentURL?.startsWith("file:")) {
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
        if (readerDrift && rel === "lib/log-maintenance/_codegen/reader.generated.ts") {
            throw Error("CP058 bound-v6 overlay refused drifted reader dependency; re-establish the producer's dependency warrant")
        }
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
        // Redirect the pinned module's on-disk data read BEFORE transpiling, so pinned code reads
        // pinned bytes. Any count but one fails closed: see PINNED_DATA_INPUTS.
        let pinnedSource = source
        const substitution = pinnedData.get(rel)
        if (substitution) {
            const occurrences = pinnedSource.split(substitution.expression).length - 1
            if (occurrences !== 1) {
                throw Error(
                    `CP058 bound-v6 overlay: expected EXACTLY ONE occurrence of the ${substitution.data} ` +
                        `path expression in ${rel} at ${version.slice(0, 10)}, found ${occurrences}. The pinned ` +
                        `module locates its data differently than this overlay assumes, so a substitution would ` +
                        `redirect some reads and leave others on the working tree. Re-establish it before trusting a run.`,
                )
            }
            pinnedSource = pinnedSource.replace(substitution.expression, substitution.replacement)
            dataServed.add(rel)
        }
        return {
            format: "module",
            shortCircuit: true,
            source: ts.transpileModule(pinnedSource, {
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
    // Ordinary runs dispose their own materialization. Evidence-retention runs keep it even
    // on a failed admission; no startup sweep or agent cleanup may erase that evidence.
    if (process.env.ICM_TEST_RETAIN_ROOTS !== "1") rmSync(dataRoot, { recursive: true, force: true })
    // A substitution that never ran is not a pass. If the module carrying pinned data did not load,
    // this producer did not exercise the path the substitution exists to pin, and a green result
    // would be green for the wrong reason.
    const unservedData = PINNED_DATA_INPUTS.filter((input) => !dataServed.has(input.module))
    if (!hits) {
        process.stderr.write("CP058 bound-v6 overlay never loaded a pinned module\n")
        process.exitCode = 90
    } else if (newAtPin.size > 0) {
        process.stderr.write(
            `CP058 bound-v6 overlay: ${newAtPin.size} module(s) unexpectedly new-at-pin: ${[...newAtPin].join(", ")}\n`,
        )
        process.exitCode = 91
    } else if (unservedData.length > 0) {
        process.stderr.write(
            `CP058 bound-v6 overlay: ${unservedData.length} pinned data input(s) never served because the ` +
                `module reading them did not load: ${unservedData.map((input) => input.module).join(", ")}\n`,
        )
        process.exitCode = 92
    } else {
        // `module(s), 0 new-at-pin` stays CONTIGUOUS: the producer's premise assertion matches on
        // exactly that span, so the data count is appended rather than inserted.
        process.stderr.write(
            `CP058 bound-v6 overlay: ${hits} pinned source module(s), 0 new-at-pin, ${dataServed.size} pinned data input(s), no on-disk changes\n`,
        )
    }
})
