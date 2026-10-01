/** Regenerate the Part B prompt fixture, refusing any change beyond the two approved mappings.
 * Run after generate:prompts: node --import tsx tests/fixtures/generate-cp067-prompt-part-b.ts */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { renderSystemPrompt, type ToolFlags } from "../../lib/prompts/index.js"

const historical = JSON.parse(
    readFileSync(new URL("./cp067-system-prompt-149f6fa.json", import.meta.url), "utf8"),
)
const OLD = "`text` is prose and reasoning"
const NEW = "`user` and `assistant` are message text by role; `reasoning` is your earlier reasoning"
const cliOld = "make protected outputs eligible during management"
const cliNew = "make protected content eligible during management"
const allOn = {
    taskProtected: true,
    managedProtected: true,
    blocksProtected: true,
    bodyProtection: true,
}
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")
const mappedBack = (text: string) => text.replace(NEW, OLD).replace(cliNew, cliOld)
const variants: Record<string, string> = {}
assert.equal(Object.keys(historical.variants).length, 128)
for (const [key, oldHash] of Object.entries(historical.variants)) {
    const flags = Object.fromEntries(
        key.split(",").map((kv) => {
            const [name, value] = kv.split("=")
            return [name, value === "1"]
        }),
    )
    const text = renderSystemPrompt({ ...flags, ...allOn } as ToolFlags)
    assert.equal(text.split(NEW).length - 1, 1, key)
    assert.equal(sha(mappedBack(text)), oldHash, `Unapproved prompt drift: ${key}`)
    variants[key] = sha(text)
}
const fullAllOnOptimize = renderSystemPrompt({
    distill: true,
    compress: true,
    prune: true,
    executeManagement: true,
    contextAwareness: true,
    modeOptimize: true,
    modeCyclic: false,
    promotionEnabled: true,
    taskCompressAnchored: true,
    protectedUserMessages: true,
    ...allOn,
})
assert.equal(mappedBack(fullAllOnOptimize), historical.fullAllOnOptimize)
writeFileSync(
    new URL("./cp067-system-prompt-part-b.json", import.meta.url),
    JSON.stringify(
        {
            source: "CP-ctx-067 Rev7 B2; raw renders, independently mapped back to the retained 149f6fa fixture",
            variants,
            fullAllOnOptimize,
        },
        null,
        2,
    ) + "\n",
)
console.log(
    "Generated 128 Part B prompt hashes and full optimize text; both approved mappings close to 149f6fa.",
)
