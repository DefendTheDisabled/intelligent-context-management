import assert from "node:assert/strict"
import { after } from "node:test"
import { execFileSync } from "node:child_process"
import { registerHooks } from "node:module"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"
import { createCompressTool } from "../../lib/tools/compress"
import { bindPreparedQueue } from "../../lib/state/bind"
import { applyManagement } from "../../lib/messages/apply-management"

export const V1_PIN = "8881b757daf91247a065de2bf4f61535c7893c4b"
export type PinnedV1Engine = Record<string, any>
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
// The controls copy has no Git metadata. Only immutable blob reads use its
// explicitly supplied source repository; module URLs/dependencies stay in ROOT.
const GIT_ROOT = resolve(process.env.ICM_V1_ORACLE_GIT_ROOT ?? ROOT)
const fixtures = new Set([
    "tests/ordinary-epoch-fixture.ts", "tests/cp077-fixture.ts",
    "tests/cp054-production-fixture.ts", "tests/legacy-protection-fixture.ts",
])
const baseModules = [
    "lib/state/state.ts", "lib/config.ts", "lib/message-ids.ts",
    "lib/state/staged-queue.ts", "lib/state/bind.ts", "lib/state/current-compression.ts",
    "lib/messages/apply-management.ts", "lib/tools/compress.ts", "lib/state/ordinary-accounting.ts",
    "lib/messages/overflow-protection.ts", "lib/messages/certified-closure-valuation.ts",
    "tests/ordinary-epoch-fixture.ts",
]
let hook: ReturnType<typeof registerHooks> | undefined
after(() => hook?.deregister())
let oracle: Promise<{ engine: PinnedV1Engine; load: (name: string) => Promise<PinnedV1Engine> }> | undefined

/** Exact Git-loaded policy/bind/render/arithmetic, with no checkout or source export.
 * Generated prompt modules are not in the pin. Tool descriptions are irrelevant here;
 * runtime prompt rendering throws, so a test cannot silently use a prompt substitute.
 * This is not a prompt-text oracle. External package dependencies remain the installed ones.
 */
export async function pinnedV1(extra: readonly string[] = []): Promise<PinnedV1Engine> {
    oracle ??= (async () => {
        assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1", "xdg-isolate preload required")
        const blobs = new Map<string, string | null>()
        const blob = (name: string): string | null => {
            assert.ok((name.startsWith("lib/") || fixtures.has(name)) &&
                !name.split("/").some((part) => part === ".." || part.startsWith(".env")),
            `oracle source outside the admitted pinned modules: ${name}`)
            if (!blobs.has(name)) {
                try {
                    blobs.set(name, execFileSync("git", ["show", `${V1_PIN}:${name}`], {
                        cwd: GIT_ROOT, encoding: "utf8", stdio: "pipe", maxBuffer: 8 * 1024 * 1024,
                    }))
                } catch { blobs.set(name, null) }
            }
            return blobs.get(name)!
        }
        const tagged = (name: string) => {
            blob(name) // The public extra-module seam has the same source admission.
            const url = pathToFileURL(resolve(ROOT, name))
            url.searchParams.set("icm3-v1", V1_PIN)
            return url.href
        }
        const isPinned = (url?: string) => url?.includes(`icm3-v1=${V1_PIN}`) === true
        const nameOf = (url: string) => relative(ROOT, fileURLToPath(url)).replaceAll("\\", "/")
        hook = registerHooks({
            resolve(specifier, context, next) {
                if (isPinned(specifier)) return { url: specifier, shortCircuit: true }
                if (!isPinned(context.parentURL)) return next(specifier, context)
                if (!specifier.startsWith(".")) return next(specifier, { ...context, parentURL: import.meta.url })
                const name = nameOf(new URL(specifier, context.parentURL).href)
                const candidates = /\.tsx?$/.test(name) ? [name]
                    : name.endsWith(".js") ? [name.replace(/\.js$/, ".ts"), name]
                    : [`${name}.ts`, `${name}/index.ts`]
                for (const candidate of candidates)
                    if (blob(candidate) !== null) return { url: tagged(candidate), shortCircuit: true }
                throw new Error(`unresolved pinned-v1 import: ${name}`)
            },
            load(url, context, next) {
                if (!isPinned(url)) return next(url, context)
                const name = nameOf(url)
                const source = name === "lib/prompts/index.ts"
                    ? `export const loadPrompt = () => ""
                       const outside = () => { throw new Error("Pinned runtime prompt rendering is outside this oracle") }
                       export const renderSystemPrompt = outside, renderResetPrompt = outside, processConditionals = outside`
                    : blob(name)
                assert.notEqual(source, null, `missing pinned module: ${name}`)
                return { format: "module", shortCircuit: true, source: ts.transpileModule(source!, {
                    fileName: name,
                    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
                }).outputText }
            },
        })
        const load = (name: string) => import(tagged(name)) as Promise<PinnedV1Engine>
        const engine: PinnedV1Engine = Object.assign({}, ...await Promise.all(baseModules.map(load)))
        assert.notEqual(engine.createCompressTool, createCompressTool)
        assert.notEqual(engine.bindPreparedQueue, bindPreparedQueue)
        assert.notEqual(engine.applyManagement, applyManagement)
        return { engine, load }
    })()
    const loaded = await oracle
    return Object.assign({}, loaded.engine, ...await Promise.all(extra.map(loaded.load)))
}
