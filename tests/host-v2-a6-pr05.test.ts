// Author: Partner-GPT 2026-11-02T04:25-06:00
// Source-only calibration: execute the driver's actual pure predicate, never its Native top level.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import ts from "typescript"

const filename = new URL("../testing/icm3-a6/walk-driver.ts", import.meta.url)
const source = ts.createSourceFile(filename.pathname, readFileSync(filename, "utf8"), ts.ScriptTarget.Latest, true)
const nodes = source.statements.filter((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "compareRestartHistory")
assert.equal(nodes.length, 1, "calibration must select the one actual driver predicate")
const javascript = ts.transpileModule(nodes[0].getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText
const compare = new Function("Buffer", javascript + "\nreturn compareRestartHistory")(Buffer) as
    (before: any, after: any, prompt: string) => any
const prompt = "A6:owned:resume Controlled native fixture; act only through the advertised tools."
const before = { model: "compact", system: [{ type: "text", text: "top-level system\n" }], messages: [
    { role: "system", content: "system bytes \t\n" },
    { role: "user", content: "historical  whitespace\n" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_original", type: "function",
        function: { name: "read", arguments: '{"path":"fixture.txt"}' } }] },
    { role: "tool", tool_call_id: "call_original", content: "result\n<icm-id>msg0001</icm-id>" },
] }
const after = () => ({ ...structuredClone(before), messages: [...structuredClone(before.messages),
    { role: "user", content: prompt } as any] })

test("PR05 predicate accepts unchanged history/system with only the new controlled prompt", () => {
    for (const content of [prompt, prompt + "\n<icm-id>msg0100</icm-id>",
        [{ type: "text", text: prompt }, { type: "text", text: "\n<icm-id>msg0100</icm-id>" }]]) {
        const current = after()
        current.messages.at(-1)!.content = content as any
        const result = compare(before, current, prompt)
        assert.equal(result.established, true)
        assert.equal(result.historyEqual, true)
        assert.equal(result.systemEqual, true)
        assert.equal(result.noRequestOnly, true)
    }
})

test("PR05 predicate discriminates historical whitespace and call identity without normalization", () => {
    for (const mutate of [
        (current: any) => { current.messages[1].content += " " },
        (current: any) => { current.messages[2].tool_calls[0].id = "call_confusable" },
    ]) {
        const current = after()
        mutate(current)
        const result = compare(before, current, prompt)
        assert.equal(result.established, true)
        assert.equal(result.historyEqual, false)
        assert.equal(result.systemEqual, true)
    }
})

test("PR05 predicate cannot ignore an additional historical message before the new prompt", () => {
    const current = after()
    current.messages.splice(current.messages.length - 1, 0, { role: "user", content: "new intervening history" } as any)
    const result = compare(before, current, prompt)
    assert.equal(result.established, true)
    assert.equal(result.historyEqual, false)
    assert.equal(result.noRequestOnly, true)
})

test("PR05 predicate compares system bytes separately, including absent versus null", () => {
    const current = after()
    current.system[0].text += " "
    assert.equal(compare(before, current, prompt).systemEqual, false)
    assert.equal(compare(before, current, prompt).historyEqual, true)
    const absent: any = structuredClone(before), explicitNull: any = after()
    delete absent.system
    explicitNull.system = null
    assert.equal(compare(absent, explicitNull, prompt).systemEqual, false)
})

test("PR05 predicate rejects a request-only tail, prompt additions and nontext prompt content", () => {
    for (const mutate of [
        (current: any) => { current.messages.push({ role: "user", content: "request-only tail" }) },
        (current: any) => { current.messages.at(-1).content += "\nextra transient content" },
        (current: any) => { current.messages.at(-1).content = [
            { type: "text", text: prompt }, { type: "image_url", image_url: { url: "fixture:image" } }] },
        (current: any) => { current.messages.at(-1).content += "\n<icm-id>msg0100</icm-id>\nextra" },
    ]) {
        const current = after()
        mutate(current)
        const result = compare(before, current, prompt)
        assert.equal(result.established, true)
        assert.equal(result.historyEqual, true)
        assert.equal(result.noRequestOnly, false)
    }
})

test("PR05 predicate reports missing/ambiguous resume evidence as unavailable, never success", () => {
    assert.equal(compare(before, before, prompt).established, false)
    const current = after()
    current.messages.push({ role: "user", content: prompt } as any)
    assert.equal(compare(before, current, prompt).established, false)
})
