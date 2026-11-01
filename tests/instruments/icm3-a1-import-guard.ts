// Author: Partner-GPT 2026-11-01T00:30-05:00
// Edited by: Partner-GPT 2026-11-01T01:49-05:00 — full C0 hash verification and ESM/type import boundaries with indirect planted control.
// Structural boundary for A1's expected producer; archives remain independently blob-verified.
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { verifyC0Export } from "../../scripts/c0-export.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const LIB = join(ROOT, "lib")
const C0 = join(ROOT, ".c0")
const own = (path: string) => resolve(path).toLowerCase()
const below = (path: string, parent: string) => {
    const value = relative(own(parent), own(path))
    return value === "" || (!value.startsWith("..") && !isAbsolute(value))
}

/** Resolve and walk own/transitive source imports, including type imports and re-exports. */
export function assertExpectedImports(
    roots: readonly string[],
    sourceOverrides: ReadonlyMap<string, string> = new Map(),
) {
    const pin = JSON.parse(readFileSync(join(ROOT, "c0-pin.json"), "utf8"))
    const verified = verifyC0Export(C0, pin.manifestSha256)
    const overrides = new Map([...sourceOverrides].map(([path, source]) => [own(path), source]))
    const seen = new Set<string>()
    const has = (path: string) => overrides.has(own(path)) || existsSync(path)
    const resolveImport = (specifier: string, importer: string) => {
        const base = specifier.startsWith("file:")
            ? fileURLToPath(specifier)
            : specifier.startsWith(".")
              ? resolve(dirname(importer), specifier)
              : isAbsolute(specifier)
                ? specifier
                : (() => {
                      // These expected modules share one package root. Match their actual
                      // ESM import condition; the schema package is import-only, so a CJS
                      // require.resolve would falsely refuse its legitimate public subpath.
                      try {
                          return fileURLToPath(import.meta.resolve(specifier))
                      } catch {
                          return createRequire(importer).resolve(specifier)
                      }
                  })()
        const candidates = [
            base,
            base.replace(/\.js$/, ".ts"),
            `${base}.ts`,
            `${base}.mts`,
            `${base}.mjs`,
            `${base}.js`,
            join(base, "index.ts"),
            join(base, "index.js"),
        ]
        const found = candidates.find(has)
        assert.ok(found, `${importer}: unresolved expected-path import ${specifier}`)
        return resolve(found)
    }
    const visit = (filename: string) => {
        const path = resolve(filename)
        assert.ok(!below(path, LIB), `A1 expected path imports worktree lib/: ${path}`)
        if (seen.has(own(path))) return
        seen.add(own(path))
        // Locked packages and the hash-verified C0 pure-host export are declared trust
        // inputs. C0's portable schema intentionally retains erased type-only aliases
        // whose packages are not exported for runtime resolution. Its source integrity is
        // separately checked by c0-check; every instrument-local edge is walked here.
        if (
            below(path, C0) ||
            path.includes(`${join("node_modules", "")}`) ||
            ![".ts", ".mts", ".mjs", ".js"].includes(extname(path))
        )
            return
        const text = overrides.get(own(path)) ?? readFileSync(path, "utf8")
        const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
        const edge = (specifier: string) => {
            if (specifier.startsWith("node:")) return
            visit(resolveImport(specifier, path))
        }
        const walk = (node: ts.Node) => {
            if (
                (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
                node.moduleSpecifier &&
                ts.isStringLiteral(node.moduleSpecifier)
            )
                edge(node.moduleSpecifier.text)
            if (
                ts.isImportTypeNode(node) &&
                ts.isLiteralTypeNode(node.argument) &&
                ts.isStringLiteral(node.argument.literal)
            )
                edge(node.argument.literal.text)
            if (
                ts.isImportEqualsDeclaration(node) &&
                ts.isExternalModuleReference(node.moduleReference) &&
                node.moduleReference.expression &&
                ts.isStringLiteral(node.moduleReference.expression)
            )
                edge(node.moduleReference.expression.text)
            if (
                ts.isCallExpression(node) &&
                (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                    (ts.isIdentifier(node.expression) && node.expression.text === "require"))
            ) {
                const argument = node.arguments[0]
                if (argument && ts.isStringLiteralLike(argument)) edge(argument.text)
                else {
                    // The sole computed Node import is bounded to the owned, blob-verified
                    // v1 archive. No arbitrary computed import is admitted on this path.
                    assert.ok(
                        path.endsWith("icm3-a1-v1.ts") &&
                            argument?.getText(file) === "pathToFileURL(join(V1_ROOT, name)).href",
                        `${path}: unreviewed computed expected-path import`,
                    )
                }
            }
            ts.forEachChild(node, walk)
        }
        walk(file)
    }
    roots.forEach(visit)
    return { modules: [...seen].sort(), c0FilesVerified: verified.files.length }
}

/** Same resolver/path for positive and confusable negative; no planted file is executed. */
export function expectedImportGuardProof() {
    const entry = join(ROOT, "tests/instruments/icm3-a1-v1.ts")
    const bridge = join(ROOT, "tests/instruments/icm3-a1-planted.ts")
    const source = readFileSync(entry, "utf8") + '\nimport "./icm3-a1-planted"\n'
    const positive = new Map([
        [entry, source],
        [bridge, 'export type { CaseSpec } from "./icm3-a1-spec"\n'],
    ])
    assertExpectedImports([entry], positive)
    const planted = new Map([
        [entry, source],
        [bridge, 'export { defaultConfig } from "../../lib/config"\n'],
    ])
    assert.throws(
        () => assertExpectedImports([entry], planted),
        /A1 expected path imports worktree lib\//,
    )
    return { positive: true, plantedIndirectImportRejected: true }
}

export const expectedRoots = () =>
    ["v1", "host", "contract"].map((name) => join(ROOT, `tests/instruments/icm3-a1-${name}.ts`))
if (process.argv.includes("--expected-import-guard"))
    console.log(
        JSON.stringify({
            ...assertExpectedImports(expectedRoots()),
            ...expectedImportGuardProof(),
        }),
    )
