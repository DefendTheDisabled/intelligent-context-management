// CP-ctx-090 T-9: the JSON schema Core offers the model for ICM's management tools.
// Core reads it through Standard JSON Schema (`schema["~standard"].jsonSchema.input`, draft 2020-12,
// packages/core/src/tool/runtime.ts:171) from the zod object ICM registers (lib/host/v2/tools.ts).
// Run with `node --import tsx scripts/cp090-offered-schemas.ts > tests/fixtures/cp090-offered-schemas.json`
// on the base commit to freeze the bytes the refusal hints must leave unchanged.
import { z } from "zod"
import { createCompressTool } from "../lib/tools/compress"
import { createDistillTool } from "../lib/tools/distill"

export function offeredSchemas(): Record<string, unknown> {
    const ctx = {} as any
    const out: Record<string, unknown> = {}
    for (const [name, tool] of [["compress", createCompressTool(ctx)], ["extract-distill", createDistillTool(ctx)]] as const) {
        const schema = z.object((tool as any).args) as any
        out[name] = schema["~standard"].jsonSchema.input({ target: "draft-2020-12" })
    }
    return out
}

if (process.argv[1] && /cp090-offered-schemas\.ts$/.test(process.argv[1])) {
    process.stdout.write(JSON.stringify(offeredSchemas(), null, 2) + "\n")
}
