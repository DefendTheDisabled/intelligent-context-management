// Author: Partner-Opus (ses_e4fcdacdcffeop9nbUETrGha9P) 2026-11-08T20:40-06:00
// ICM's tool inputs on the v2 host carry their argument descriptions (lib/host/v2/tools.ts toolInput).
// Found by the M3b native walk on Core a801: the real request's execute-management schema had
// refreshInstructions and continuity without descriptions, as had every other ICM tool argument.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { z } from "zod"
import { registerManagementTools, toolInput } from "../lib/host/v2/tools"
import { INSTRUCTION_REFRESH_DESCRIPTION } from "../lib/host/v2/instruction-refresh"
import { createCompressTool, createDistillTool, createExecuteTool, createPruneTool } from "../lib/tools"

const target = { target: "draft-2020-12" as const }
/** JSON-schema paths that carry a description, below the root. */
const described = (node: any, path = "$", out: Record<string, string> = {}) => {
    if (!node || typeof node !== "object") return out
    if (path !== "$" && typeof node.description === "string") out[path] = node.description
    for (const [key, value] of Object.entries(node.properties ?? {})) described(value, `${path}.${key}`, out)
    if (node.items) described(node.items, `${path}[]`, out)
    for (const [index, value] of (node.anyOf ?? []).entries()) described(value, `${path}|${index}`, out)
    return out
}
// Arguments are static; only execute-management reads its context, for the refresh argument.
const tools = () => ({
    compress: createCompressTool({} as any),
    prune: createPruneTool({} as any),
    "extract-distill": createDistillTool({} as any),
    "execute-management": createExecuteTool({ refreshInstructions: async () => "refreshed" } as any),
})
const EXPECTED: Record<string, string[]> = {
    compress: ["$.topic", "$.content.startId", "$.content.endId", "$.content.summary", "$.preserve", "$.replace"],
    prune: ["$.ids"],
    "extract-distill": ["$.targets", "$.targets[].id", "$.targets[].extractions", "$.targets[].extractions[].startString",
        "$.targets[].extractions[].endString", "$.targets[].distillation"],
    "execute-management": ["$.continuity", "$.refreshInstructions"],
}

describe("v2 tool input: argument descriptions reach Core's JSON Schema", () => {
    it("premise: ICM's zod offers Standard Schema without JSON Schema, and a converter with another registry loses every description", () => {
        // Core (tool/runtime.ts standardJsonSchema) uses a schema's own jsonSchema when present, else its own zod's
        // toJSONSchema, whose registry is not ICM's. If ICM's zod gains jsonSchema, reassess toolInput.
        assert.equal("jsonSchema" in (z.object({}) as any)["~standard"], false)
        for (const [name, tool] of Object.entries(tools())) {
            const foreign = z.toJSONSchema(z.object(tool.args), { ...target, io: "input", metadata: z.registry() } as any)
            assert.deepEqual(described(foreign), {}, name)
        }
    })

    it("every ICM tool's input carries each argument description, as ICM's own zod renders it", () => {
        for (const [name, tool] of Object.entries(tools())) {
            const input = toolInput(tool.args) as any
            const schema = input["~standard"].jsonSchema.input(target)
            assert.deepEqual(schema, z.toJSONSchema(z.object(tool.args), { ...target, io: "input" }), name)
            assert.deepEqual(Object.keys(described(schema)), EXPECTED[name], name)
            assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema")
        }
        const execute = (toolInput(tools()["execute-management"].args) as any)["~standard"].jsonSchema.input(target)
        assert.equal(execute.properties.refreshInstructions.description, INSTRUCTION_REFRESH_DESCRIPTION)
    })

    it("Standard JSON Schema targets: draft-07 and openapi-3.0 render their dialects in both directions; others throw", () => {
        const input = (toolInput(tools()["execute-management"].args) as any)["~standard"].jsonSchema
        const warn = console.warn
        const warnings: unknown[] = []
        console.warn = (...args: unknown[]) => { warnings.push(args) }
        try {
            for (const io of ["input", "output"] as const) {
                assert.equal(input[io]({ target: "draft-2020-12" }).$schema, "https://json-schema.org/draft/2020-12/schema", io)
                assert.equal(input[io]().$schema, "https://json-schema.org/draft/2020-12/schema", io)
                assert.equal(input[io]({ target: "draft-07" }).$schema, "http://json-schema.org/draft-07/schema#", io)
                const openapi = input[io]({ target: "openapi-3.0" })
                assert.equal(openapi.$schema, undefined, io)
                assert.equal(openapi.properties.refreshInstructions.description, INSTRUCTION_REFRESH_DESCRIPTION, io)
                for (const unsupported of ["draft-7", "draft-04", "draft-2019-09", "", "toString", "__proto__"])
                    assert.throws(() => input[io]({ target: unsupported }), /unsupported JSON Schema target/, `${io} ${unsupported}`)
            }
        } finally {
            console.warn = warn
        }
        // zod's own "Invalid target" warning would mean a target was passed through untranslated.
        assert.deepEqual(warnings, [])
    })

    it("validation stays ICM's zod: valid input passes, invalid input reports issues", async () => {
        const input = toolInput(tools().prune.args) as any
        assert.equal(input["~standard"].vendor, "zod")
        assert.equal(input["~standard"].version, 1)
        assert.deepEqual(await input["~standard"].validate({ ids: ["msg0001-abcdef"] }), { value: { ids: ["msg0001-abcdef"] } })
        const bad = await input["~standard"].validate({ ids: 7 })
        assert.ok(Array.isArray(bad.issues) && bad.issues.length > 0)
    })

    it("registration hands Core the described input", async () => {
        const added: any[] = []
        const host = {
            location: { directory: "C:/m3b" },
            tool: { transform: async (edit: (editor: any) => void) => { edit({ add: (tool: any) => added.push(tool) }); return { dispose: async () => {} } } },
            permission: { defaults: async () => ({ dispose: async () => {} }), assert: async () => {} },
        }
        const registration = await registerManagementTools(host as any, {
            "execute-management": { effect: "allow", tool: tools()["execute-management"] },
        })
        const schema = added[0].input["~standard"].jsonSchema.input(target)
        assert.equal(schema.properties.continuity.description.length > 0, true)
        assert.equal(schema.properties.refreshInstructions.description, INSTRUCTION_REFRESH_DESCRIPTION)
        await registration.dispose()
    })
})
