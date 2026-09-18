/**
 * CP-ctx-058 L8a — TEST-ONLY overlay that makes ONE loader package fail AT ITS `await import`.
 *
 * WHAT THIS EXISTS TO REACH, and why the obvious route is dead. Design Rev 2 §3 asks that the
 * shared-loader failure be produced by the real import seam AFTER pin verification. The L8a-4
 * landing produced it one step earlier, at loader-identity VERIFICATION, and recorded the import
 * call itself as UNEXERCISED (`cp058-phase-b-lifecycle.test.ts` docblock; plan §7.63 deviation 3).
 *
 * The route the brief proposed — point an injected `dependencyRoot` at a scratch copy whose entry
 * throws — CANNOT reach it, and that is source-established rather than assumed:
 * `vocabulary-asset-engine.ts:450` uses `dependencyRoot` only to locate the files
 * `verifyLoaderIdentity` READS, while `:370` imports `loaderAsset.entry` — the INVENTORY'S BARE
 * SPECIFIER, resolved by the process's own resolver. A scratch root therefore fails at
 * VERIFICATION (the arm already exercised), never at import.
 *
 * WHAT DOES REACH IT. A `load` hook, which is the LAST stage of a module load:
 *
 *   `import.meta.resolve(entry)`  →  resolve hook only  →  UNHOOKED here, so `deriveLoaderRoot`
 *                                                          still derives the REAL package root
 *   `verifyLoaderIdentity(...)`   →  plain `readFile`   →  UNHOOKED, so the REAL pinned bytes are
 *                                                          read and their digests VERIFY
 *   `await import(entry)`         →  resolve THEN load  →  HOOKED, and the module throws while
 *                                                          EVALUATING
 *
 * So verification passes on the genuine installed tree and the failure lands in the `catch` at
 * `vocabulary-asset-engine.ts:372`. That is the seam, reached with nothing corrupted: no file in
 * `node_modules` is touched, and the effect is confined to this child process.
 *
 * ⚠ THIS IS AN INSTRUMENT, NOT A PRODUCT SEAM. The brief forbids adding a seam to the product for
 * a test's benefit, and none is added — `registerHooks` is Node's own module-customization API, and
 * this is the technique `cp054-source-overlay.mjs` and `cp058-bound-v6-overlay.mjs` already
 * established in this portfolio. Module evaluation throwing is also the TRUEST analogue of the
 * condition the product's own message names: "the installed <package> cannot execute on this host"
 * is what a wrong-ABI native build, or a runtime that cannot evaluate the module, actually does.
 *
 * NEVER writes source, changes config, or installs code.
 */
import { registerHooks } from "node:module"

const TARGET_SPECIFIER = "@huggingface/tokenizers"

if (process.env.CP058_LOADER_IMPORT_FAILURE !== "1") {
    throw Error("CP058_LOADER_IMPORT_FAILURE=1 is required — this overlay is never implicit")
}

/**
 * Resolve the target ONCE, here, through the same resolver the product will use.
 *
 * Matching on the resolved href rather than on the specifier string is what keeps this honest: the
 * hook fires for the exact module the inventory's specifier reaches, so it cannot miss because the
 * product spelled the specifier differently, and cannot over-reach onto a same-named file elsewhere.
 */
let targetHref
try {
    targetHref = import.meta.resolve(TARGET_SPECIFIER)
} catch (cause) {
    throw Error(
        `CP058 loader-import overlay cannot resolve ${TARGET_SPECIFIER}; the dependency must be ` +
            `installed for this instrument to target it (${String(cause)})`,
    )
}

let hits = 0
registerHooks({
    load(url, context, nextLoad) {
        if (url !== targetHref) return nextLoad(url, context)
        hits++
        // Throwing DURING EVALUATION, not from the hook: a hook that throws is a loader error, while
        // this is the module itself failing to execute — which is what `:376` claims happened.
        return {
            format: "module",
            shortCircuit: true,
            source:
                `throw new Error(${JSON.stringify(
                    "CP058 T8 instrument: simulated host-incompatible build of " + TARGET_SPECIFIER,
                )})\n`,
        }
    },
})

process.on("exit", () => {
    // A run where the hook never fired is NOT a pass: it would mean the product never reached the
    // import at all, and every "the three HF profiles failed" assertion downstream would be green
    // for the wrong reason — satisfied by the verification-stage failure this arm exists to be
    // DISTINGUISHED from. Fail closed and say which.
    if (!hits) {
        process.stderr.write(
            `CP058 loader-import overlay: ${TARGET_SPECIFIER} was NEVER imported, so the import seam ` +
                `was not exercised; any downstream failure came from an earlier stage\n`,
        )
        process.exitCode = 90
        return
    }
    process.stderr.write(
        `CP058 loader-import overlay: ${TARGET_SPECIFIER} import intercepted ${hits} time(s), no on-disk changes\n`,
    )
})
