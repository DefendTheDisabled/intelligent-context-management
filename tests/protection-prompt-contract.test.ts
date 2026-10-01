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

// CP-ctx-062 §3.3 S04 re-homed these. The Task anchor now calls compress's **Anchors** contract
// and keeps its promote clause nested under it; the config-neutral `preserve` rule left the shared
// prompt for the `preserve` argument (D05) and **Anchors**, so the unconditional reach rule is
// what immediately precedes the anchor. The retired sentence is kept only as a negative.
const TASK_ANCHOR_SENTENCE =
    "A protected Task return follows the compress tool's **Anchors** contract: compression flows *around* it."
const TASK_PROMOTE_SENTENCE =
    "To fold a protected Task return into the summary, promote its message first."
const REACH_SENTENCE = "Select an instrument whose defined reach covers it."
const RETIRED_PRESERVE_SENTENCE =
    "`preserve` keeps a message whole by its message ref. By a tool output's compound ref it keeps that output with its message's reasoning and text; the message's other tool outputs are removed unless protected from compression."
const TASK_FOLD_LINE =
    "Task returns are not compress anchors in this configuration — a range containing one can fold its whole message into your summary; to keep it, name it in `preserve` (a callback by its message ref, `msgNNNN`)."

describe("CP-ctx-054 L7a system prompt conditionals", () => {
    it("uses the protective absent defaults independently: promotion shown, Task anchoring hidden", () => {
        const rendered = renderSystemPrompt(BASE_FLAGS)

        assert.ok(rendered.includes("`icm-cmd promote <ref> [<ref> ...]` makes it eligible"))
        assert.ok(rendered.includes(REACH_SENTENCE), "the config-neutral reach rule remains")
        assert.equal(
            rendered.includes(RETIRED_PRESERVE_SENTENCE),
            false,
            "the preserve rule left the shared prompt",
        )
        // Its config-neutral homes: tool descriptions and argument descriptions are module
        // constants, rendered the same whatever the Task-anchor or promotion configuration.
        assert.ok(
            loadPrompt("compress-tool-spec").includes(
                "`preserve` names additional anchors or whole messages to retain.",
            ),
        )
        assert.ok(
            src("lib/tools/compress.ts").includes(
                "a synchronous tool-output compound ref keeps that output as an anchor (see **Anchors**).",
            ),
        )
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
            enabled.includes(`${REACH_SENTENCE} ${TASK_ANCHOR_SENTENCE} ${TASK_PROMOTE_SENTENCE}`),
        )

        const promotionDisabled = renderSystemPrompt({
            ...BASE_FLAGS,
            promotionEnabled: false,
            taskCompressAnchored: true,
        })
        assert.ok(promotionDisabled.includes(`${REACH_SENTENCE} ${TASK_ANCHOR_SENTENCE}`))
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
                "- **`icm-cmd promote <ref> [<ref> ...]`** — make protected content eligible during management",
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

    // CP-ctx-047 Block 1: this pinned the `<manageable-outputs>` paragraph byte-exactly, which is
    // where the region address boundary was taught. That paragraph is REPLACED, not deleted, by
    // the `<context-topology>` legend plus a ref-grammar paragraph, so the pin moves with the
    // teaching rather than being retired: the legend states what the surface measures, and the ref
    // grammar states the address form for each scale — message, tool output, async callback
    // REGION, and block.
    //
    // CP-ctx-062 S02 rewrote the legend. Its duplicate `icm-cmd enumerate` sentence is cut — the
    // unconditional CLI bullet is that command's home — and with it the false claim that a row
    // showing no `protected:` or `withheld` field is eligible for the operations its ref takes: an
    // absent protection field is not a complete targetability verdict (CP-ctx-062 §2; the R06
    // source comments were corrected with it). That claim is pinned ABSENT below.
    //
    // Both literals are still byte-exact and are still rendered under BASE_FLAGS (distill +
    // compress + prune all on), which is what makes them exercise the three derived union tags
    // Block 1 introduced — `<body-tools>`, `<compound-refs>`, `<block-refs>` — in their
    // all-enabled variant. The constructability negatives below are unchanged and still load-
    // bearing: they are what stops the legend from re-acquiring a "you can build a ref yourself"
    // claim, and they are paired with the positives above rather than standing alone.
    it("ships the exact address legend and ref grammar, and removes the constructability and row-eligibility claims", () => {
        const rendered = renderSystemPrompt(BASE_FLAGS)
        const legend =
            "`<context-topology>` estimates tokens by band — message-position fifths, oldest to newest: `user` and `assistant` are message text by role; `reasoning` is your earlier reasoning; `tools` includes call inputs and results; `regions` are asynchronous Task callbacks; `blocks` are compressed summaries. `managed` is the subset already produced by management; `body-protected` is the subset protected from `extract-distill` or `prune`."
        const refGrammar =
            "A message ref is its `<icm-id>` tag, `msgNNNN`. A tool output's ref adds the first six characters of its CallID after the provider prefix — `msg0005-01NFqK` — or more where six would repeat within the message. An asynchronous Task callback's region ref adds the tag it returned in — `msg0042-task_result` or `msg0042-task_error`. A compressed block is its `bN`."

        assert.ok(rendered.includes(legend), "the `<context-topology>` legend ships byte-exactly")
        assert.ok(rendered.includes(refGrammar), "the ref grammar ships byte-exactly")
        assert.equal(
            rendered.includes("is eligible for the operations its ref takes"),
            false,
            "the row-eligibility claim is gone (CP-ctx-062 S02)",
        )
        assert.equal(
            rendered.includes("`icm-cmd enumerate` lists messages with their totals"),
            false,
            "the duplicate enumerate sentence is cut; the CLI bullet is the command's home",
        )
        assert.equal(rendered.includes("manageable-outputs"), false, "retired list tag is gone")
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
                "- **`icm-cmd promote <ref> [<ref> ...]`** — make protected content eligible during management",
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

        // CP-ctx-062 §3.2 C: the rule form and its `preserve` extension, in the **Anchors** section.
        assert.ok(prompt.includes("An output protected from compression is an **anchor**."))
        assert.ok(prompt.includes("`preserve` names additional anchors or whole messages to retain."))
        assert.ok(
            prompt.includes("A trajectory-complete range consolidates cleanly around its anchors."),
        )
        // A CONDITIONAL proposition over protected classes — not a claim that a Task callback is
        // always protected (CP-ctx-062 §7 T-FLAGS).
        assert.ok(
            prompt.includes(
                "A protected asynchronous Task callback, or a protected user-authored message, stays whole.",
            ),
        )
        // The description is one module constant for every configuration, so it carries no
        // promotion affordance: the Task-return promote cue lives in system.md S04 under
        // <promotion-enabled>, and the compress-local promote sentence is retired.
        assert.equal(prompt.includes("icm-cmd promote"), false)
        assert.equal(
            prompt.includes(
                "Promote a return with `icm-cmd promote` when protection is what bars the operation you intend",
            ),
            false,
        )
        // Retired CP-ctx-054 wordings.
        assert.equal(
            prompt.includes(
                "each output protected against compress (and any output you name with `preserve`) is an **anchor**",
            ),
            false,
        )
        assert.equal(
            prompt.includes(
                "An anchor passes through any compress range while the eligible surrounding messages consolidate into your summary.",
            ),
            false,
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
                'Compound ref of the tool output (e.g., "msg0005-01NFqK"), or of a region of an asynchronous Task callback (e.g., "msg0042-task_result")',
            ),
        )
        assert.ok(
            prune.includes(
                'Targets to prune: compound refs — a tool output (e.g., "msg0005-01NFqK"), or an async Task callback\\\'s returned region (e.g., "msg0042-task_result") — which may be mixed in one call; or eligible compressed-block IDs (e.g., "b3"), which take a call of their own',
            ),
        )
        // CP-ctx-062 D05 — byte-exact over the WHOLE new description, same standard as the two
        // above it. It keeps CP-ctx-061 BLOCK 16's current-parent requirement and synchronous
        // compound restriction, and states no promotion prerequisite.
        assert.ok(
            compress.includes(
                "Refs within the range to retain; each must resolve to a message still in the conversation. A message ref keeps the whole message, and is how a Task callback is kept; a synchronous tool-output compound ref keeps that output as an anchor (see **Anchors**).",
            ),
        )
        assert.equal(
            compress.includes("Refs within the selected range to keep beside the summary."),
            false,
            "CP-ctx-061's describe is replaced, not supplemented",
        )
        assert.equal(distill.includes("promoted asynchronous Task callback"), false)
        assert.equal(prune.includes("promoted async Task callback"), false)
        // CP-ctx-047 Block 7 (E-05, E-06): both descriptions also dropped the clause sending the
        // agent to the retired list. The two `includes` above are byte-exact over the WHOLE new
        // description, so they already fail if the clause returns — these negatives are the
        // cheaper, more legible statement of the same fact, and are paired with those positives
        // rather than standing in for them.
        assert.equal(distill.includes("<manageable-outputs>"), false)
        assert.equal(prune.includes("<manageable-outputs>"), false)
        assert.equal(compress.includes("promoted asynchronous Task callback"), false)
    })

    it("preserves the three CP-055 system.md lines byte-for-byte, at their CP-ctx-062 wording", () => {
        // CP-ctx-062 S07 and S08 rewrote the first two lines; the invariants they carry — at most
        // one management-tool call per message, per-target merit inside a batch, staging with
        // validation against the queue, and whole-queue application — are pinned in the new text,
        // never dropped. S07's compress clause sits behind a <compress> tag in source, so the pin
        // stops at the tag. The third line is unchanged.
        const source = src("lib/prompts/system.md")
        for (const line of [
            "**Right-size operations.** Stage related work in deliberate, bounded passes; at most one management-tool call per message, with several targets allowed in a call. Size each pass for the text it must generate; give intricate material focused attention and batch straightforward targets without combining their merit judgments.",
            "**Decisions stage; execution transforms.** During a management phase your operations queue rather than apply — each is validated fully when you make it, against the queue your earlier calls built. `execute-management` applies the queue once, as a whole.",
            "When you do manage, assess each operation — context management decisions warrant deliberation, and that deliberation belongs between calls.",
        ]) {
            assert.ok(source.includes(line))
        }
        for (const retired of [
            "Issue at most one management-tool call per message — several targets in one call.",
            "Plan in bounded operations as ever. A queue you never execute is discarded when the phase closes.",
        ]) {
            assert.equal(source.includes(retired), false, `retired CP-055 wording: ${retired}`)
        }
    })
})

/**
 * CP-ctx-047 step 6 - the runtime directives and rejects the removal rewrote.
 *
 * WHY THIS EXISTS: the step-6 mutation calibration reverted each of these three strings toward
 * the retired surface and killed NOTHING across 3,877 tests. They are model-visible on every
 * management entry, every overflow completion and every scale-mismatch reject, so a type-1 zero
 * here is exactly the class the suite could not observe. Each pin is a POSITIVE assertion on the
 * live text plus a NEGATIVE on the retired phrasing, so a revert fails loudly rather than going
 * unguarded (the shape Block 11 used).
 */
describe("CP-ctx-047 step 6 - runtime strings do not name the retired surface", () => {
    it("the management-entry directive names the live addressing surfaces", () => {
        const s = src("lib/messages/inject.ts")
        assert.ok(
            s.includes("reports what your context holds"),
            "the management-entry directive must name what replaced the list",
        )
        assert.equal(s.includes("the eligible tool outputs are now shown"), false)
        assert.equal(s.includes("message ranges the list cannot show"), false)
    })

    it("the overflow completion directive names the live addressing surfaces", () => {
        const s = src("lib/messages/overflow-protection.ts")
        assert.ok(s.includes("reports what your context holds"))
        assert.equal(s.includes("Management tools are licensed and the eligible items are shown."), false)
    })

    it("the scale-mismatch rejects name the rejecting tool, not 'Body tools'", () => {
        const s = src("lib/tools/manage-rejects.ts")
        assert.ok(s.includes("takes a compound ref naming an output inside it."))
        assert.ok(s.includes("for this callback's returned content."))
        assert.equal(s.includes("Body tools take"), false)
    })

    it("no lib/ runtime string still spells the retired element", () => {
        for (const f of [
            "lib/messages/inject.ts",
            "lib/messages/overflow-protection.ts",
            "lib/tools/manage-rejects.ts",
            "lib/tools/prune.ts",
            "lib/tools/prune-shared.ts",
            "lib/tools/distill.ts",
            "lib/commands/promote.ts",
        ]) {
            const s = src(f)
            // POSITIVE CONTROL: the probe must be able to see the token at all.
            assert.ok(
                src("lib/prompts/system.md").includes("<context-topology>"),
                "probe is void - it cannot see a token that is present",
            )
            assert.equal(
                s.includes("<manageable-outputs>"),
                false,
                `${f} still spells the retired element`,
            )
        }
    })
})
