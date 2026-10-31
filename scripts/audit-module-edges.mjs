// Source-only CP054 inspection: compiler-erased runtime edges versus the committed baseline.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { posix } from "node:path"
import ts from "typescript"
import madge from "madge"

const paths = [...new Set(execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "server.ts", "tui.ts", "rpc.ts", "lib/*.ts", "lib/**/*.ts"], { encoding: "utf8" }).trim().split(/\r?\n/))]
const baselinePaths = new Set(execFileSync("git", ["ls-tree", "-r", "--name-only", "a69608d2a80152a20810079a74a2218d81dd64d6"], { encoding: "utf8" }).trim().split(/\r?\n/))
const known = new Set(paths)
const resolveEdge = (file, target) => {
    if (!target.startsWith(".")) return undefined
    const stem = posix.normalize(posix.join(posix.dirname(file), target)).replace(/\.js$/, "")
    return [stem, `${stem}.ts`, `${stem}/index.ts`].find((name) => known.has(name))
}
function graph(read, runtime) {
    return Object.fromEntries(paths.map((file) => {
        const source = read(file)
        const text = runtime ? ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText : source
        const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
        const edges = []
        for (const node of tree.statements) {
            if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
                const edge = resolveEdge(file, node.moduleSpecifier.text)
                if (edge) edges.push(edge)
            }
        }
        return [file, [...new Set(edges)]]
    }))
}
const baseline = (path) => baselinePaths.has(path) ? execFileSync("git", ["show", `a69608d2a80152a20810079a74a2218d81dd64d6:${path}`], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }) : ""
const current = (path) => readFileSync(path, "utf8")
// Confusable positive/negative: type-only use of an ordinary import must also erase.
const probe = ts.transpileModule('import { A } from "./a"; import { b } from "./b"; export const value: A = b()', { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText
if (probe.includes('"./a"') || !probe.includes('"./b"')) throw new Error("compiler edge calibration failed")
const before = graph(baseline, true), after = graph(current, true)
const all = graph(current, false)
const cycles = (await madge(after)).circular()
const beforeCycles = (await madge(before)).circular()
const introduced = Object.entries(after).flatMap(([file, edges]) => edges.filter((edge) => !before[file].includes(edge)).map((edge) => [file, edge]))
const reaches = (from, to, seen = new Set()) => from === to || (!seen.has(from) && (seen.add(from), (after[from] ?? []).some((next) => reaches(next, to, seen))))
const detectorCycles = (await madge("lib", { fileExtensions: ["ts"] })).circular().map((cycle) => cycle.map((path) => `lib/${path.replaceAll("\\", "/")}`))
const hasEveryEdge = (cycle, graph) => cycle.every((file, i) => graph[file]?.includes(cycle[(i + 1) % cycle.length]))
const detectorClasses = { typeErased: [], existingRuntime: [], introducedRuntime: [] }
for (const cycle of detectorCycles) {
    detectorClasses[!hasEveryEdge(cycle, after) ? "typeErased" : hasEveryEdge(cycle, before) ? "existingRuntime" : "introducedRuntime"].push(cycle)
}
const late = []
for (const file of paths) {
    const tree = ts.createSourceFile(file, current(file), ts.ScriptTarget.Latest, true)
    let body = false
    for (const node of tree.statements) {
        if (ts.isImportDeclaration(node)) { if (body) late.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}`) }
        else if (!ts.isExportDeclaration(node)) body = true
    }
}
console.log(JSON.stringify({ files: paths.length, allImportCycles: (await madge(all)).circular().length, detectorCycleClasses: Object.fromEntries(Object.entries(detectorClasses).map(([name, items]) => [name, items.length])), baselineRuntimeCycleCount: beforeCycles.length, currentRuntimeCycleCount: cycles.length, baselineRuntimeCycles: beforeCycles, introducedRuntimeEdges: introduced, introducedCyclicEdges: introduced.filter(([from, to]) => reaches(to, from)), runtimeCycles: cycles, trailingImports: late }, null, 2))
