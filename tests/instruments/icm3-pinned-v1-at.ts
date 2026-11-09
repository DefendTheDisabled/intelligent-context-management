// Author: FX1 (Associate-Opus, ses_e4247b5a0ffeA2GKDG79dlYdT2) 2026-11-08T19:14-06:00
// The pin-parameterized form of `icm3-pinned-v1.ts`: exact Git-loaded canonical v1 modules at
// ANY pinned commit, several pins side by side in one process, with no checkout or source export.
//
// Same contract as the single-pin loader it generalizes:
//  - Executable sources are the pin's own Git blobs (`git show <pin>:<path>`), transpiled only
//    (no type check), never a worktree module. External packages resolve from this worktree's
//    installed dependencies, as the single-pin loader's do.
//  - Source admission: only `lib/**` and the explicitly admitted fixture helpers, never a path
//    segment `..` or `.env*`.
//  - Generated prompt modules are not in a pin. `lib/prompts/index.ts` is replaced by an empty
//    `loadPrompt` and throwing renderers, so nothing can silently use a prompt substitute; this is
//    not a prompt-text oracle.
// Differences: the URL tag carries the pin (`icm3-v1-at=<sha>`), so one hook serves every pin and
// never collides with the single-pin loader's `icm3-v1=` tag; and the hook is released by
// `releasePinnedV1At()` rather than a `node:test` hook, so a plain generator script can use it.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { registerHooks } from "node:module"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"

export type PinnedV1AtEngine = Record<string, any>
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
// A controls copy has no Git metadata; only immutable blob reads use the supplied repository.
const GIT_ROOT = resolve(process.env.ICM_V1_ORACLE_GIT_ROOT ?? ROOT)
const TAG = "icm3-v1-at"
const admittedFixtures = new Set(["tests/ordinary-epoch-fixture.ts"])
const blobs = new Map<string, string | null>()
let hook: ReturnType<typeof registerHooks> | undefined

function admitted(name: string): boolean {
    return (
        (name.startsWith("lib/") || admittedFixtures.has(name)) &&
        !name.split("/").some((part) => part === ".." || part.startsWith(".env"))
    )
}

function blob(pin: string, name: string): string | null {
    assert.match(pin, /^[0-9a-f]{40}$/, `pins are full commit IDs: ${pin}`)
    assert.ok(admitted(name), `oracle source outside the admitted pinned modules: ${name}`)
    const key = `${pin}:${name}`
    if (!blobs.has(key)) {
        try {
            blobs.set(
                key,
                execFileSync("git", ["show", key], {
                    cwd: GIT_ROOT,
                    encoding: "utf8",
                    stdio: "pipe",
                    maxBuffer: 16 * 1024 * 1024,
                }),
            )
        } catch {
            blobs.set(key, null)
        }
    }
    return blobs.get(key)!
}

const pinOf = (url?: string): string | null => {
    if (!url?.startsWith("file:")) return null
    return new URL(url).searchParams.get(TAG)
}
const nameOf = (url: string) => {
    const bare = new URL(url)
    bare.search = ""
    return relative(ROOT, fileURLToPath(bare.href)).replaceAll("\\", "/")
}
function tagged(pin: string, name: string): string {
    blob(pin, name) // the public module seam has the same source admission
    const url = pathToFileURL(resolve(ROOT, name))
    url.searchParams.set(TAG, pin)
    return url.href
}

const PROMPT_STUB = `export const loadPrompt = () => ""
const outside = () => { throw new Error("Pinned runtime prompt rendering is outside this oracle") }
export const renderSystemPrompt = outside, renderResetPrompt = outside, processConditionals = outside`

function ensureHook(): void {
    if (hook) return
    hook = registerHooks({
        resolve(specifier, context, next) {
            if (pinOf(specifier)) return { url: specifier, shortCircuit: true }
            const pin = pinOf(context.parentURL)
            if (!pin) return next(specifier, context)
            if (!specifier.startsWith("."))
                return next(specifier, { ...context, parentURL: import.meta.url })
            const name = nameOf(new URL(specifier, context.parentURL).href)
            const candidates = /\.tsx?$/.test(name)
                ? [name]
                : name.endsWith(".js")
                  ? [name.replace(/\.js$/, ".ts"), name]
                  : [`${name}.ts`, `${name}/index.ts`]
            for (const candidate of candidates)
                if (blob(pin, candidate) !== null)
                    return { url: tagged(pin, candidate), shortCircuit: true }
            throw new Error(`unresolved pinned-v1 import at ${pin.slice(0, 8)}: ${name}`)
        },
        load(url, context, next) {
            const pin = pinOf(url)
            if (!pin) return next(url, context)
            const name = nameOf(url)
            const source = name === "lib/prompts/index.ts" ? PROMPT_STUB : blob(pin, name)
            assert.notEqual(source, null, `missing pinned module at ${pin.slice(0, 8)}: ${name}`)
            return {
                format: "module",
                shortCircuit: true,
                source: ts.transpileModule(source!, {
                    fileName: name,
                    compilerOptions: {
                        target: ts.ScriptTarget.ES2022,
                        module: ts.ModuleKind.ESNext,
                    },
                }).outputText,
            }
        },
    })
}

/** True when the pin's objects are readable here (the generator and loader need Git). */
export function pinAvailable(pin: string): boolean {
    try {
        execFileSync("git", ["cat-file", "-e", `${pin}^{commit}`], { cwd: GIT_ROOT, stdio: "pipe" })
        return true
    } catch {
        return false
    }
}

/** Load the named modules of one pin and merge their exports (later names win). */
export async function pinnedV1At(
    pin: string,
    modules: readonly string[],
): Promise<PinnedV1AtEngine> {
    assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1", "xdg-isolate preload required")
    ensureHook()
    const loaded = await Promise.all(
        modules.map((name) => import(tagged(pin, name)) as Promise<PinnedV1AtEngine>),
    )
    return Object.assign({}, ...loaded)
}

export function releasePinnedV1At(): void {
    hook?.deregister()
    hook = undefined
}
