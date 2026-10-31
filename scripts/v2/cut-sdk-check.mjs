import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"

// Type erasure is checked in source AND in both emitted forms, including kept policy code.
function runtimeSdk(text, file) {
    const hits = [], source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    function visit(node) {
        if (ts.isImportDeclaration(node) && /^@opencode-ai\/sdk(?:\/|$)/.test(node.moduleSpecifier.text)) {
            const c = node.importClause
            const erased = c?.isTypeOnly || (!c?.name && c?.namedBindings && ts.isNamedImports(c.namedBindings) &&
                c.namedBindings.elements.length && c.namedBindings.elements.every((s) => s.isTypeOnly))
            if (!erased) hits.push(node.getText(source))
        }
        if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === "require") &&
            node.arguments[0] && ts.isStringLiteral(node.arguments[0]) && /^@opencode-ai\/sdk(?:\/|$)/.test(node.arguments[0].text)) hits.push(node.getText(source))
        ts.forEachChild(node, visit)
    }
    visit(source)
    return hits
}
assert.equal(runtimeSdk('import { x } from "@opencode-ai/sdk"', "positive.ts").length, 1)
assert.equal(runtimeSdk('const x = require("@opencode-ai/sdk/v2")', "positive.js").length, 1)
assert.equal(runtimeSdk('import type { X } from "@opencode-ai/sdk/v2"', "confusable.ts").length, 0)
function files(dir, suffix) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(join(dir, e.name), suffix) : e.name.endsWith(suffix) ? [join(dir, e.name)] : [])
}
const populations = {
    source: [...files("lib", ".ts"), "server.ts", "tui.ts", "rpc.ts"],
    dist: files("dist", ".js"),
    packet: ["server.js", "tui.js", "rpc.js", "cli.js"].map((f) => join("packet/v2", f)),
}
for (const [population, paths] of Object.entries(populations)) {
    const hits = paths.flatMap((file) => runtimeSdk(readFileSync(file, "utf8"), file).map((hit) => ({ file, hit })))
    assert.deepEqual(hits, [], `${population}: no runtime SDK import or require`)
}
console.log(JSON.stringify({ controls: 3, paths: Object.fromEntries(Object.entries(populations).map(([k, v]) => [k, v.length])), runtimeSdkImports: 0 }))
