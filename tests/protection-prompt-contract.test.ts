import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { hostSessionClient } from "./host-session-fixture.js"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { loadPrompt, renderSystemPrompt, type ToolFlags } from "../lib/prompts/index.js"
import { defaultConfig } from "../lib/config.js"
import { createSystemPromptHandler } from "../lib/hooks.js"
import { createSessionState } from "../lib/state/state.js"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const src = (path: string): string => readFileSync(join(ROOT, path), "utf8")

const BASE_FLAGS: ToolFlags = {
    distill: true,
    compress: true,
    prune: true,
    executeManagement: true,
    contextAwareness: true,
    modeOptimize: true,
}

const TASK_ANCHOR_SENTENCE =
    "A protected task return is kept the same way without your naming it: compression flows *around* it."
const TASK_PROMOTE_SENTENCE =
    "To consolidate a finished Task-bearing message *into* the summary, `icm-cmd promote` it first, then compress."
const PRESERVE_SENTENCE =
    "`preserve` keeps a message whole by its message ref. By a tool output's compound ref it keeps that output with its message's reasoning and text; the message's other tool outputs are removed unless protected from compression."
const TASK_FOLD_LINE =
    "Task returns are not compress anchors in this configuration — a range containing one can fold its whole message into your summary; to keep it, name it in `preserve` (a callback by its message ref, `msgNNNN`)."

describe("CP-ctx-054 L7a system prompt conditionals", () => {
    it("uses the protective absent defaults independently: promotion shown, Task anchoring hidden", () => {
        const rendered = renderSystemPrompt(BASE_FLAGS)

        assert.ok(rendered.includes("`icm-cmd promote <ref> [<ref> ...]` makes it eligible"))
        assert.ok(rendered.includes(PRESERVE_SENTENCE), "the config-neutral preserve rule remains")
        assert.equal(rendered.includes(TASK_ANCHOR_SENTENCE), false)
        assert.equal(rendered.includes(TASK_PROMOTE_SENTENCE), false)
    })

    it("renders the Task anchor by C membership and nests its promote clause under E", () => {
        const enabled = renderSystemPrompt({
            ...BASE_FLAGS,
            promotionEnabled: true,
            taskCompressAnchored: true,
        })
        assert.ok(
            enabled.includes(
                `${PRESERVE_SENTENCE} ${TASK_ANCHOR_SENTENCE} ${TASK_PROMOTE_SENTENCE}`,
            ),
        )

        const promotionDisabled = renderSystemPrompt({
            ...BASE_FLAGS,
            promotionEnabled: false,
            taskCompressAnchored: true,
        })
        assert.ok(promotionDisabled.includes(`${PRESERVE_SENTENCE} ${TASK_ANCHOR_SENTENCE}`))
        assert.equal(promotionDisabled.includes(TASK_PROMOTE_SENTENCE), false)
    })

    it("gates system.md promotion affordances under E=false while retaining the user-message caution", () => {
        const rendered = renderSystemPrompt({
            ...BASE_FLAGS,
            promotionEnabled: false,
            taskCompressAnchored: true,
            protectedUserMessages: true,
        })

        assert.equal(
            rendered.includes("`icm-cmd promote <ref> [<ref> ...]` makes it eligible"),
            false,
        )
        assert.equal(
            rendered.includes(
                "- **`icm-cmd promote <ref> [<ref> ...]`** — make protected outputs eligible during management",
            ),
            false,
        )
        assert.equal(
            rendered.includes(
                ", and where something worth refining is protected, *carefully determine* whether to promote it",
            ),
            false,
        )
        assert.equal(rendered.includes("; `icm-cmd promote` operates within it"), false)
        assert.ok(rendered.includes("Promoting one warrants enhanced scrutiny"))
        assert.ok(rendered.includes("A promoted one is reachable by compress alone."))
    })

    it("ships the exact region/list address boundary and removes the constructability claim", () => {
        const rendered = renderSystemPrompt(BASE_FLAGS)
        const expected =
            "The environment provides a `<manageable-outputs>` list showing the **tool outputs and Task callback regions** currently eligible for output-level management. Each is identified by a compound ref — the message ref from `<icm-id>` tags, then what names the thing inside it: a tool output takes the first 6 unique characters of the tool's CallID, after stripping any provider prefix like `toolu_` (e.g., `msg0005-01NFqK`); a region of an asynchronous Task callback takes that region's tag in full (e.g., `msg0042-task_result`). Each line reads `compound-ref: tool, parameter (~tokens) [hint]`, optionally with a position `(pos ~N%)`. For a tool output, **extract-distill** and **prune** resolve only refs in this phase's eligibility map — what this list shows, plus anything it holds beyond a display cap, filters out while you have it staged, or admits when you promote it; **prune** also accepts eligible block IDs. A Task callback's region ref resolves by its tag. This list does not — and cannot — bound your management: **`compress` targets message *ranges* (`msgNNNN` to `msgNNNN`) across the whole conversation**, addressed by the `<icm-id>` tags already on every message, never enumerated here. An empty list means no unprotected tool outputs or Task callback regions are currently eligible; message ranges remain compressible regardless."

        assert.ok(rendered.includes(expected))
        assert.equal(rendered.includes("You can construct a compound ref"), false)
        assert.equal(rendered.includes("Only compound refs in this list are valid"), false)
    })

    it("derives the flags at the production hook by Task membership, not C-list non-emptiness", async () => {
        const renderThroughHook = async (
            compressProtectedTools: string[],
            promotionEnabled: boolean,
        ): Promise<string> => {
            const config: any = structuredClone(defaultConfig)
            config.tools.compress.protectedTools = compressProtectedTools
            config.contextAwareness.promotion.enabled = promotionEnabled
            const state: any = createSessionState()
            state.agentName = "test-agent"
            state.modelId = "test-model"
            const logger: any = {
                info() {},
                debug() {},
                warn() {},
                error() {},
                forSession() {
                    return this
                },
            }
            const output = { system: ["ordinary base system"] }
            await createSystemPromptHandler(
                new Map([["ses_l7a", state]]),
                logger,
                config,
                hostSessionClient([]),
            )(
                {
                    sessionID: "ses_l7a",
                    model: {
                        id: "test-model",
                        providerID: "test-provider",
                        limit: { context: 200_000, output: 16_000 },
                    },
                },
                output,
            )
            return output.system.join("\n")
        }

        const customOnly = await renderThroughHook(["custom"], false)
        assert.equal(customOnly.includes(TASK_ANCHOR_SENTENCE), false)
        assert.equal(customOnly.includes(TASK_PROMOTE_SENTENCE), false)
        assert.equal(
            customOnly.includes(
                "- **`icm-cmd promote <ref> [<ref> ...]`** — make protected outputs eligible during management",
            ),
            false,
        )

        const taskProtected = await renderThroughHook(["custom", "task"], true)
        assert.ok(
            taskProtected.includes(TASK_ANCHOR_SENTENCE),
            "membership is the positive control",
        )
        assert.ok(taskProtected.includes(TASK_PROMOTE_SENTENCE), "E=true is the positive control")

        const taskProtectedPromotionDisabled = await renderThroughHook(["task"], false)
        assert.ok(
            taskProtectedPromotionDisabled.includes(TASK_ANCHOR_SENTENCE),
            "C and E are derived independently",
        )
        assert.equal(taskProtectedPromotionDisabled.includes(TASK_PROMOTE_SENTENCE), false)
    })
})

describe("CP-ctx-054 L7a config-neutral compress prompt", () => {
    it("states anchor authority as a rule rather than the default Task configuration", () => {
        const prompt = loadPrompt("compress-tool-spec")

        assert.ok(
            prompt.includes(
                "each output protected against compress (and any output you name with `preserve`) is an **anchor**",
            ),
        )
        assert.ok(
            prompt.includes(
                "Those preserved outputs — alongside any protected ones — are the anchors your summary consolidates around.",
            ),
        )
        assert.ok(
            prompt.includes(
                "An anchor passes through any compress range while the eligible surrounding messages consolidate into your summary.",
            ),
        )
        assert.ok(
            prompt.includes(
                "Promote a return with `icm-cmd promote` when protection is what bars the operation you intend",
            ),
        )
        assert.equal(prompt.includes("protected task return"), false)
        assert.equal(prompt.includes("default-protected task returns"), false)
        assert.equal(
            prompt.includes("Task returns within any compress range are preserved by default"),
            false,
        )
    })
})

describe("CP-ctx-054 L7a single-homed C=0 Task-fold disclosure", () => {
    it("owns the exact line in one leaf and makes both entry builders import it", () => {
        const leaf = src("lib/messages/task-fold-line.ts")
        const inject = src("lib/messages/inject.ts")
        const overflow = src("lib/messages/overflow-protection.ts")

        assert.ok(leaf.includes(JSON.stringify(` ${TASK_FOLD_LINE}`)))
        assert.ok(inject.includes('import { TASK_FOLD_LINE } from "./task-fold-line"'))
        assert.ok(overflow.includes('import { TASK_FOLD_LINE } from "./task-fold-line"'))
        assert.equal(inject.includes(TASK_FOLD_LINE), false, "ordinary entry calls the leaf")
        assert.equal(overflow.includes(TASK_FOLD_LINE), false, "overflow entry calls the leaf")
    })
})

describe("CP-ctx-054 L7a model-visible parameter descriptions", () => {
    it("removes the false promotion prerequisite from all three config-neutral descriptions", () => {
        const distill = src("lib/tools/distill.ts")
        const prune = src("lib/tools/prune.ts")
        const compress = src("lib/tools/compress.ts")

        assert.ok(
            distill.includes(
                'Compound ref from the <manageable-outputs> list (e.g., "msg0005-01NFqK"), or of a region of an asynchronous Task callback (e.g., "msg0042-task_result")',
            ),
        )
        assert.ok(
            prune.includes(
                'Targets to prune: compound refs — a tool output from the <manageable-outputs> list (e.g., "msg0005-01NFqK"), or an async Task callback\\\'s returned region (e.g., "msg0042-task_result") — which may be mixed in one call; or eligible compressed-block IDs (e.g., "b3"), which take a call of their own',
            ),
        )
        assert.ok(
            compress.includes(
                "Refs within the range to keep beside the summary: a message ref keeps the whole message; a tool output's compound ref keeps that output and its message's text, and its other tool outputs are removed unless protected from compression",
            ),
        )
        assert.equal(distill.includes("promoted asynchronous Task callback"), false)
        assert.equal(prune.includes("promoted async Task callback"), false)
        assert.equal(compress.includes("promoted asynchronous Task callback"), false)
    })

    it("preserves the three CP-055 system.md lines byte-for-byte", () => {
        const source = src("lib/prompts/system.md")
        for (const line of [
            "**Right-size operations.** Stage related work as several bounded operations in deliberate sequence rather than as one oversized call. Issue at most one management-tool call per message — several targets in one call. Each extract-distill target and each compression summary is text you generate in a single response, so a large call is a heavy generation — split it into clean, complete passes, each worth doing.",
            "**Decisions stage; execution transforms.** During a management phase your operations queue rather than apply — each is validated fully when you make it, against the queue your earlier calls built, and your context transforms only when you execute the queue: once, as a whole. Plan in bounded operations as ever. A queue you never execute is discarded when the phase closes.",
            "When you do manage, assess each operation — context management decisions warrant deliberation, and that deliberation belongs between calls.",
        ]) {
            assert.ok(source.includes(line))
        }
    })
})
