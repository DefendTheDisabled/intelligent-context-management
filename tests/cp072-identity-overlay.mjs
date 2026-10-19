/** Test-only, in-memory variants. Exact single-site selectors fail loudly on drift. */
import { registerHooks } from "node:module"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { relative } from "node:path"
import ts from "typescript"

const root = fileURLToPath(new URL("../", import.meta.url))
const mode = process.env.CP072_IDENTITY_MUTATION
const policy = process.env.CP072_BOTH_ZERO_POLICY
const mutations = {
    "helper-birth": [
        "object-identity",
        "return expected.birthNs !== 0n && expected.birthNs === current.birthNs",
        "return true",
    ],
    "verified-final": [
        "reconcile",
        "sameIncarnation(expectedFinal, finalIdentity)",
        "__cp072Weak(expectedFinal, finalIdentity)",
    ],
    pair: [
        "reconcile",
        "sameIncarnation(finalIdentity, occupant)",
        "__cp072Weak(finalIdentity, occupant)",
    ],
    "pair-eexist": [
        "reconcile",
        "sameIncarnation(finalIdentity, raced)",
        "__cp072Weak(finalIdentity, raced)",
    ],
    "temp-cleanup": [
        "archive-writer",
        "sameIncarnation(promotion, currentTemp)",
        "__cp072Weak(promotion, currentTemp)",
    ],
    "attempt-cleanup": [
        "removal",
        "sameIncarnation(promoted, current)",
        "__cp072Weak(promoted, current)",
    ],
    "unlink-floor": [
        "removal",
        "sameIncarnation(expected, current)",
        "__cp072Weak(expected, current)",
    ],
    "wrong-occupant": [
        "removal",
        "sameIncarnation(request.occupantIdentity, occupant)",
        "__cp072Weak(request.occupantIdentity, occupant)",
    ],
}
if (mode !== undefined && !Object.hasOwn(mutations, mode))
    throw Error("Unknown CP072 identity mutation")
if (policy !== undefined && !["accept", "refuse"].includes(policy))
    throw Error("Unknown CP072 zero-birth policy")
let mutationHits = 0
let policyHits = 0
registerHooks({
    load(url, context, nextLoad) {
        if (!url.startsWith("file:")) return nextLoad(url, context)
        const file = fileURLToPath(url)
        const rel = relative(root, file).replaceAll("\\", "/")
        const target = mode === undefined ? null : mutations[mode]
        const mutate = target !== null && rel === `lib/log-maintenance/${target[0]}.ts`
        const zero = policy !== undefined && rel === "lib/log-maintenance/object-identity.ts"
        if (!mutate && !zero) return nextLoad(url, context)
        let source = readFileSync(file, "utf8").replaceAll("\r\n", "\n")
        const replaceOnce = (needle, replacement) => {
            if (source.split(needle).length !== 2)
                throw Error(`CP072 overlay selector drift: ${needle}`)
            source = source.replace(needle, replacement)
        }
        if (zero) {
            // A one-line DD-4 default change must not invalidate either policy test.
            const declarations = source.match(
                /^export const BOTH_ZERO_BIRTH_POLICY: "accept" \| "refuse" = "(?:accept|refuse)"$/gm,
            )
            if (declarations?.length !== 1)
                throw Error("CP072 overlay selector drift: DD-4 constant")
            replaceOnce(
                declarations[0],
                `export const BOTH_ZERO_BIRTH_POLICY: "accept" | "refuse" = "${policy}"`,
            )
            policyHits++
        }
        if (mutate) {
            replaceOnce(target[1], target[2])
            if (mode !== "helper-birth")
                source =
                    'import { mayBeSameObject as __cp072Weak } from "./object-identity"\n' + source
            mutationHits++
        }
        return {
            format: "module",
            shortCircuit: true,
            source: ts.transpileModule(source, {
                compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
                fileName: file,
            }).outputText,
        }
    },
})
process.on("exit", () => {
    if ((mode !== undefined && mutationHits !== 1) || (policy !== undefined && policyHits !== 1)) {
        process.stderr.write(
            `CP072 overlay target not loaded exactly once: mutation=${mutationHits} policy=${policyHits}\n`,
        )
        process.exitCode = 90
    }
})
