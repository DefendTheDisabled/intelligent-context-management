/**
 * CP-ctx-090 C6 / T-9 — ICM's refusal hints for a missing compress argument.
 *
 * Core decodes a call's arguments against the zod object ICM registers, through Standard Schema, and
 * prints each issue as `- <path>: <issue.message>` (Core `packages/core/src/tool/runtime.ts:65-101`); ICM's
 * hints reach the agent through that message. The JSON schema Core offers the model
 * (`~standard.jsonSchema.input`, draft 2020-12, runtime.ts:171) must stay byte-equal to the base: the
 * frozen copy was generated from the base commit by `scripts/cp090-offered-schemas.ts`.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { z } from "zod"
import { createCompressTool } from "../lib/tools/compress"
import { createDistillTool } from "../lib/tools/distill"
import { MISSING_CONTENT_HINT, MISSING_SUMMARY_HINT } from "../lib/tools/argument-hints"
import { offeredSchemas } from "../scripts/cp090-offered-schemas"

const schemas = {
    compress: z.object((createCompressTool({} as any) as any).args),
    "extract-distill": z.object((createDistillTool({} as any) as any).args),
}
/** Core's `formatInputIssues` issue lines, without its "Arguments provided" tail. */
async function issues(name: keyof typeof schemas, value: unknown): Promise<string[]> {
    const result = await (schemas[name] as any)["~standard"].validate(value)
    if (!result.issues) return []
    // Core's path rendering: numbers as `[n]`, keys joined by `.`.
    return result.issues.slice(0, 5).map((issue: any) => {
        const path = (issue.path ?? []).reduce((path: string, segment: any) => {
            const key = typeof segment === "object" ? segment.key : segment
            if (typeof key === "number") return `${path}[${key}]`
            return path === "" ? String(key) : `${path}.${String(key)}`
        }, "") || "root"
        return `- ${path}: ${issue.message}`
    })
}

describe("CP-ctx-090 C6 — missing-argument hints", () => {
    it("T-9a the offered JSON schema is byte-equal to the base (compress and extract-distill)", () => {
        const frozen = readFileSync(new URL("./fixtures/cp090-offered-schemas.json", import.meta.url), "utf8")
        assert.equal(JSON.stringify(offeredSchemas(), null, 2) + "\n", frozen.replace(/\r\n/g, "\n"))
    })

    it("T-9b a copied {} compress call: zod's default on topic, the content hint on content", async () => {
        assert.deepEqual(await issues("compress", {}), [
            "- topic: Invalid input: expected string, received undefined",
            `- content: ${MISSING_CONTENT_HINT}`,
        ])
    })

    it("T-9c a compress call with content but no summary prints the summary hint", async () => {
        assert.deepEqual(await issues("compress", { topic: "t", content: { startId: "msg0001", endId: "msg0002" } }), [
            `- content.summary: ${MISSING_SUMMARY_HINT}`,
        ])
    })

    it("T-9d a present value of the wrong type, or null, keeps zod's default text", async () => {
        assert.deepEqual(await issues("compress", { topic: "t", content: "msg0001" }), [
            "- content: Invalid input: expected object, received string",
        ])
        assert.deepEqual(await issues("compress", { topic: "t", content: null }), [
            "- content: Invalid input: expected object, received null",
        ])
        assert.deepEqual(await issues("compress", { topic: "t", content: { startId: "a", endId: "b", summary: 7 } }), [
            "- content.summary: Invalid input: expected string, received number",
        ])
    })

    it("T-9e extract-distill keeps zod's default text (no hint ships for it)", async () => {
        assert.deepEqual(await issues("extract-distill", {}), ["- targets: Invalid input: expected array, received undefined"])
    })

    it("T-9f each hint starts with zod's own sentence for an absent value", () => {
        assert.ok(MISSING_CONTENT_HINT.startsWith("Invalid input: expected object, received undefined. "))
        assert.ok(MISSING_SUMMARY_HINT.startsWith("Invalid input: expected string, received undefined. "))
    })

    it("T-9g valid calls decode unchanged", async () => {
        assert.deepEqual(await issues("compress", { topic: "t", content: { startId: "msg0001", endId: "msg0002", summary: "s" } }), [])
        assert.deepEqual(await issues("extract-distill", { targets: [{ id: "msg0001-abc123", distillation: "d" }] }), [])
    })
})
