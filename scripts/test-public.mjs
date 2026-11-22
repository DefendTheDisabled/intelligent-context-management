// `npm run test:public`: the test files that need no C0 export.
//
// The C0 export (`.c0/`, written by `npm run c0:export` from an acf-opencode clone at the commit in
// `c0-pin.json`) holds the pinned sources of acf-opencode's context API. A test file is left out
// when it, or any file it reaches through relative imports, mentions `.c0/` anywhere, comments
// included. Everything else runs with the same preloads as `npm test`. `npm test` remains the full
// suite and keeps its C0 check.
//
// The rule is conservative, not a proof. Import edges are the union of TypeScript's own import
// scan (static, re-export, side-effect and literal dynamic imports, comments ignored) and a
// pattern that also counts quoted relative paths after `from`, `import` and `require(`, even in
// comments; a doubtful edge leaves a file out rather than in. Two kinds of reach are invisible to
// it: an import whose path is computed at run time, and the lazy import of acf-opencode's context
// runtime in lib/host/v2/capability.ts, which tests/c0-runtime-alias.mjs maps to `.c0/`. CI runs
// the selection in a fresh checkout with no `.c0/`, so a file that reaches the export either way
// fails there rather than passing unnoticed.
//
//   npm run test:public                              run the selected files
//   npm run test:public -- --test-concurrency=8      extra arguments go to `node --test`
//   node scripts/test-public.mjs --list              print the selection and exit
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const testsDir = join(root, "tests")
// Quoted relative paths after `from`, `import`, `import(` and `require(`, in any quote style.
const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|\brequire\s*\(\s*)["'`](\.{1,2}\/[^"'`]+)["'`]/g
const C0_REFERENCE = /\.c0\//

const sources = new Map()
function read(file) {
    if (!sources.has(file)) sources.set(file, readFileSync(file, "utf8"))
    return sources.get(file)
}

function resolveImport(from, specifier) {
    const base = resolve(dirname(from), specifier)
    const candidates = [
        base,
        base.replace(/\.js$/, ".ts"),
        base.replace(/\.mjs$/, ".mts"),
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.mts`,
        `${base}.mjs`,
        `${base}.js`,
        join(base, "index.ts"),
    ]
    return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile())
}

const edges = new Map()
function importsOf(file) {
    if (!edges.has(file)) {
        const text = read(file)
        const specifiers = new Set([...text.matchAll(RELATIVE_IMPORT)].map((match) => match[1]))
        for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles)
            if (/^\.{1,2}\//.test(fileName)) specifiers.add(fileName)
        const found = []
        for (const specifier of specifiers) {
            const target = resolveImport(file, specifier)
            if (target && /\.(?:[cm]?[jt]sx?)$/.test(target)) found.push(target)
        }
        edges.set(file, found)
    }
    return edges.get(file)
}

/** True when the file or anything it imports through relative paths refers to `.c0/`. */
function needsC0(entry) {
    const seen = new Set([entry])
    const queue = [entry]
    while (queue.length > 0) {
        const file = queue.pop()
        if (C0_REFERENCE.test(read(file))) return true
        for (const next of importsOf(file))
            if (!seen.has(next)) {
                seen.add(next)
                queue.push(next)
            }
    }
    return false
}

const all = readdirSync(testsDir)
    .filter((name) => name.endsWith(".test.ts"))
    .sort()
    .map((name) => join(testsDir, name))
const selected = all.filter((file) => !needsC0(file))
const toArg = (file) => relative(root, file).replaceAll("\\", "/")

const args = process.argv.slice(2)
if (args.includes("--list")) {
    for (const file of selected) console.log(toArg(file))
    console.error(`${selected.length} of ${all.length} test files need no C0 export`)
    process.exit(0)
}

console.error(
    `test:public: ${selected.length} of ${all.length} test files ` +
        `(${all.length - selected.length} need the C0 export and run under \`npm test\`)`,
)
const result = spawnSync(
    process.execPath,
    [
        "--import",
        "tsx",
        "--import",
        "./tests/xdg-isolate.mjs",
        "--test",
        ...args,
        ...selected.map(toArg),
    ],
    { cwd: root, stdio: "inherit" },
)
if (result.error) throw result.error
process.exit(result.status ?? 1)
