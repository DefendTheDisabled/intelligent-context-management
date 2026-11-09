// Author: Partner-Opus (ses_e4fcdacdcffeop9nbUETrGha9P) 2026-11-08T20:40-06:00
// Edited by: Partner-Opus (ses_e50a9950fffeDqxFqYm6WeLm4T) 2026-11-08T23:23-06:00 — M3f: ICM's zod (4.6.7) supplies the
// Standard JSON Schema itself, so the toolInput wrapper is gone; these tests now read the input as registered.
// ICM's tool inputs on the v2 host carry their argument descriptions (lib/host/v2/tools.ts registration).
// Found by the M3b native walk on Core a801: the real request's execute-management schema had
// refreshInstructions and continuity without descriptions, as had every other ICM tool argument.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { z } from "zod"
import { registerManagementTools } from "../lib/host/v2/tools"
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
/** Each tool's input exactly as registration hands it to Core. */
async function registered(): Promise<Record<string, any>> {
    const added: any[] = []
    const host = {
        location: { directory: "C:/m3b" },
        tool: { transform: async (edit: (editor: any) => void) => { edit({ add: (tool: any) => added.push(tool) }); return { dispose: async () => {} } } },
        permission: { defaults: async () => ({ dispose: async () => {} }), assert: async () => {} },
    }
    const registration = await registerManagementTools(host as any, Object.fromEntries(
        Object.entries(tools()).map(([name, tool]) => [name, { effect: "allow" as const, tool }]),
    ))
    await registration.dispose()
    return Object.fromEntries(added.map((tool) => [tool.name, tool.input]))
}

describe("v2 tool input: argument descriptions reach Core's JSON Schema", () => {
    it("premise: ICM's zod supplies Standard JSON Schema itself, and a converter with another registry loses every description", () => {
        // Core (tool/runtime.ts standardJsonSchema) uses a schema's own jsonSchema when present, else its own zod's
        // toJSONSchema. zod 4.1.8 had no jsonSchema and kept descriptions in a registry Core's zod could not read.
        assert.equal("jsonSchema" in (z.object({}) as any)["~standard"], true)
        for (const [name, tool] of Object.entries(tools())) {
            const foreign = z.toJSONSchema(z.object(tool.args), { ...target, io: "input", metadata: z.registry() } as any)
            assert.deepEqual(described(foreign), {}, name)
        }
    })

    it("every ICM tool's registered input carries each argument description, as ICM's own zod renders it", async () => {
        const inputs = await registered()
        assert.deepEqual(Object.keys(inputs).sort(), Object.keys(EXPECTED).sort())
        for (const [name, tool] of Object.entries(tools())) {
            const schema = inputs[name]["~standard"].jsonSchema.input(target)
            assert.deepEqual(schema, z.toJSONSchema(z.object(tool.args), { ...target, io: "input" }), name)
            assert.deepEqual(Object.keys(described(schema)), EXPECTED[name], name)
            assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema")
        }
        const execute = inputs["execute-management"]["~standard"].jsonSchema.input(target)
        assert.equal(execute.properties.refreshInstructions.description, INSTRUCTION_REFRESH_DESCRIPTION)
    })

    it("Standard JSON Schema targets: draft-2020-12, draft-07 and openapi-3.0 render their dialects in both directions", async () => {
        // Core asks for draft-2020-12 only. zod's method also accepts its own target aliases, which nothing in Core asks for.
        const input = (await registered())["execute-management"]["~standard"].jsonSchema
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
            }
        } finally {
            console.warn = warn
        }
        // zod's own "Invalid target" warning would mean a standard target was not recognized.
        assert.deepEqual(warnings, [])
    })

    it("validation stays ICM's zod: valid input passes, invalid input reports issues", async () => {
        const input = (await registered()).prune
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
