import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { renderSystemPrompt, loadPrompt, type ToolFlags } from "../lib/prompts/index"
import { cp066Fence } from "./cp066-prompt-fences.js"

/**
 * CP-038 4.15 / 4.15-EXACT - the prompt, schema, and help contract (lane 1i).
 *
 * Asserts the GENERATED corpus, because that is what the model receives: source .md is
 * compiled by `scripts/generate-prompts.ts` into `lib/prompts/_codegen/*.generated.ts`, and
 * `renderSystemPrompt` / `loadPrompt` are the two real runtime routes (4.15.10 parity).
 *
 * Three assertion classes, all contract:
 *   POS - the PROPOSED text landed.
 *   NEG - the superseded form is gone. Its value depends on a POS on the same surface;
 *         together they prove the surface is real rather than empty.
 *   RET - a NO-CHANGE ruling still holds. Per 4.15.10 the NO-CHANGE rulings are contract and
 *         are regression-tested like the changes; a silent loss here is a contract breach.
 *
 * Flags: rendered with every tool enabled, promotion and Task anchoring included. Since
 * CP-ctx-062, the S04/S05/S06/S07 homes carry <compress>, <task-compress-anchored> and
 * <promotion-enabled> conditionals, so a narrower render would vacuously pass their pins.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const src = (p: string): string => readFileSync(join(ROOT, p), "utf8")

const ALL_TOOLS: ToolFlags = {
    distill: true,
    compress: true,
    prune: true,
    executeManagement: true,
    contextAwareness: true,
    modeOptimize: true,
    promotionEnabled: true,
    taskCompressAnchored: true,
}

const system = () => renderSystemPrompt(ALL_TOOLS)

// --- 4.15-EXACT PROPOSED spans, byte-exact -------------------------------------------------

// COMPOSED with CP-033 A.4.4, which rewrites this exact sentence to give prune its block reach
// (`, or an eligible block, when it carries`). The pin FIRED when CP-033 landed, which is the
// pin working rather than breaking: CP-038's own composition rule is that S-7's sentence must
// stay immediately followed by S-1, and that is the property still asserted below. S-1 itself is
// untouched and byte-exact — CP-033 A.4.4 is explicit that S-1 rewrites the LATER clauses of
// this paragraph, is disjoint from both CP-033 spans, and must be carried byte-exact.
// CP-040 edits neither span; if a later CP rewrites this sentence again, advance the constant
// and keep the adjacency assertion, never the reverse.
//
// CP-ctx-062 §3.3 S04 then replaced the whole paragraph carrying S-7 and S-1, so their
// composition has no surface left to hold it. Each sentence's FUNCTION moved to a single home:
// S-7's content-versus-block reach to prune's own description (P), S-1's scale rule to the
// `preserve` argument description (D05) and compress's **Anchors** contract. The adjacency pin
// therefore moves to the paragraph that replaced them, and both retired sentences are pinned
// ABSENT from the shared prompt so neither survives as a second, drifting home.
const S7 =
    "Prune removes a tool output's content, or an eligible block, when it carries no signal forward."
const S1_OPENING = "`preserve` keeps a message whole by its message ref."
// CP-ctx-066 §3.2 (P2) then extended the reach rule's first sentence ("across your whole
// context"); the pin takes the approved fence rather than a retyped copy.
const REACH = cp066Fence("3.2").proposed

describe("CP-038 4.15.1 - system.md (S-1, S-6, S-7), as re-homed by CP-ctx-062", () => {
    it("S-7 + S-1's functions live at their single homes; the reach rule leads straight into the Anchors call", () => {
        const s = system()
        // ALL_TOOLS enables compress, Task anchoring and promotion, so S04 renders whole.
        assert.ok(
            s.includes(
                `${REACH} A protected Task return follows the compress tool's **Anchors** contract: compression flows *around* it.`,
            ),
            "the reach rule is immediately followed by the Anchors call",
        )
        assert.ok(!s.includes(S7), "S-7's sentence left the shared prompt")
        assert.ok(!s.includes(S1_OPENING), "S-1's preserve rule left the shared prompt")
        // S-7's content-versus-block reach, at its home.
        assert.ok(
            loadPrompt("prune-tool-spec").includes(
                "`prune` stages removal of a tool output's content or asynchronous Task-return region, leaving a stub, or removal of an eligible compressed block in full.",
            ),
            "S-7 home",
        )
        // S-1's scale rule, at its homes: whole message versus synchronous anchor, and the
        // selective sibling outcome.
        assert.ok(
            src("lib/tools/compress.ts").includes(
                "A message ref keeps the whole message, and is how a Task callback is kept; a synchronous tool-output compound ref keeps that output as an anchor (see **Anchors**).",
            ),
            "S-1 home (D05)",
        )
        assert.ok(
            loadPrompt("compress-tool-spec").includes(
                "A synchronous anchor stays with its message's reasoning and text; that message's other outputs remain compress candidates unless independently protected or preserved.",
            ),
            "S-1 home (Anchors)",
        )
    })

    it("S-6 carries the adopted term `recoverable`, not the authority token", () => {
        const s = system()
        assert.ok(s.includes("recent recoverable tool output"))
        // Both reversed forms: the unqualified original and the `eligible` regression S-6 reverses.
        assert.ok(!s.includes("withholds enough recent tool output to keep the request sendable"))
        assert.ok(!s.includes("recent eligible tool output"))
    })

    it("negative corpus: superseded system.md forms are absent", () => {
        const s = system()
        assert.ok(!s.includes("Prune removes a whole tool output"))
        assert.ok(!s.includes("they stay as anchors while the eligible surrounding process consolidates"))
    })

    it("RET: the S-2..S-5 NO-CHANGE rulings survive, at their CP-ctx-062 homes", () => {
        const s = system()
        const c = loadPrompt("compress-tool-spec")
        assert.ok(s.includes("Context management decisions are irreversible."), "S-5")
        assert.ok(s.includes("the same deliberation as any irreversible operation"), "S-3")
        // S-2 lived in the tool inventory (CP-ctx-062 S01 deleted it) and S-4 in the compression-
        // summary paragraph (S06 replaced it). Each ruling survives at the single home that took
        // its function: compress's effect on its own description, the load-bearing property on
        // **Summary quality**. The retired wordings are pinned absent, not kept beside them.
        assert.ok(
            c.includes(
                "it stages replacement of a contiguous conversation range with a supplied synthesis of its eligible content.",
            ),
            "S-2 home",
        )
        assert.ok(
            s.includes("**Summary quality.** Authored distillation and compression are load-bearing"),
            "S-4 home",
        )
        assert.ok(!s.includes("Replaces the raw sequence with your summary."), "S-2 retired wording")
        assert.ok(!s.includes("A compression replaces its whole range with your summary"), "S-4 retired wording")
        // S-7's reach contrast: each instrument's reach is defined once, on its own description,
        // and the shared rule selects by that defined reach.
        assert.ok(
            loadPrompt("extract-distill-tool-spec").includes(
                "stages replacement of a tool output's content or asynchronous Task-return region",
            ),
            "S-7 reach contrast (extract-distill)",
        )
        assert.ok(
            c.includes("`compress` is the one instrument that reaches reasoning and dialogue"),
            "S-7 reach contrast (compress)",
        )
        assert.ok(s.includes("Select an instrument whose defined reach covers it."), "S-7 reach rule")
    })
})

describe("CP-038 4.15.2 + CP-ctx-048 - compress.md", () => {
    const compress = () => loadPrompt("compress-tool-spec")

    it("POS: the functions CP-038's compress.md spans carried landed at CP-ctx-062's wording", () => {
        // CP-ctx-062 §3.2 C replaced the whole description; its exact bytes are pinned in
        // prompt-optimization-contract.test.ts. These are the CP-038 span functions, re-pointed.
        const c = compress()
        const schema = src("lib/tools/compress.ts")
        assert.ok(
            c.includes("stages replacement of a contiguous conversation range with a supplied synthesis of its eligible content."),
            "C-0 range effect over eligible content",
        )
        assert.ok(
            schema.includes("Start of the inclusive range: a current msgNNNN or bN ref."),
            "C-8 message-or-block IDs (D01)",
        )
        assert.ok(c.includes("An output protected from compression is an **anchor**."), "C-1 anchor rule")
        assert.ok(
            c.includes("A synchronous anchor stays with its message's reasoning and text"),
            "C-1 retention unit",
        )
        assert.ok(
            c.includes("A trajectory-complete range consolidates cleanly around its anchors."),
            "C-2 capability",
        )
        assert.ok(c.includes("`preserve` names additional anchors or whole messages to retain."), "C-3")
        assert.ok(c.includes("where its text belongs"), "C-9")
        assert.ok(
            schema.includes("Last message or block in the range, at or after startId."),
            "C-10 boundary order (D02)",
        )
    })

    it("CP-ctx-048 removes the duplicate format rendering without losing prompt or schema homes", () => {
        const c = compress()
        assert.ok(!c.includes("THE FORMAT OF COMPRESS"))
        assert.ok(!c.includes("`topic`: Short label"))
        assert.ok(!c.includes("To preserve specific tool outputs within a range"))

        // Retained prompt method: anchors keep their own section; compressed-block disposition is
        // taught where it is discharged — the carry FORM here (CP-ctx-063 C5, guarded token), the
        // must-carry-or-replace OBLIGATION on `content.summary` (CP-ctx-062 D03).
        assert.ok(c.includes("## Anchors"))
        assert.ok(c.includes("end a line with `(bN)` where its text belongs"))

        // Registered schema remains the argument-shape home; these are top-level siblings in source.
        const schema = src("lib/tools/compress.ts")
        assert.ok(schema.includes("content: tool.schema"))
        assert.ok(schema.includes("preserve: tool.schema"))
        assert.ok(schema.includes("replace: tool.schema"))
        assert.ok(schema.includes("Every block in the range must be carried or named in `replace`."))
    })

    it("NEG: every superseded compress.md form is absent", () => {
        const c = compress()
        assert.ok(!c.includes("replacing all messages in the range"), "C-0")
        // The article-bearing form C-7 removes. Neither other negative entry is a substring
        // of it, which is why it needs its own assertion.
        assert.ok(!c.includes("replacing all content in the range"), "C-7")
        assert.ok(!c.includes("identified by message IDs."), "C-8")
        assert.ok(!c.includes("Protected anchors pass through"), "C-1")
        assert.ok(!c.includes("stay in place as anchors while the eligible surrounding process"), "C-1")
        assert.ok(!c.includes("whole step"), "C-3")
        assert.ok(!c.includes("task returns always pass through as anchors regardless"), "C-6")
        assert.ok(!c.includes("where that block's content is relevant"), "C-9")
        assert.ok(!c.includes("must reference a message **at or before**"), "C-10")
        // CP-ctx-047 Block 11 retires reading A ("preserve keeps the whole containing message").
        // These are the regression guards: reverting any of the three surfaces re-introduces one.
        assert.ok(!c.includes("whole containing message"), "Block 11: retired preserve/anchor unit")
        assert.ok(!c.includes("entire containing message"), "Block 11: retired C-1 retention unit")
        assert.ok(!c.includes("not surgical part-only retention"), "Block 11: :20 sentence deleted")
    })

    it("RET: C-4/C-5 and the untouched neighbours survive, at their CP-ctx-062 homes", () => {
        const c = compress()
        // Pin map :154 (P01) - irreversibility's PROPERTY moved from compress-local text to the
        // shared "Context management decisions are irreversible." sentence. It must reach every
        // agent that can stage, so it is checked in all seven nonempty staging-tool subsets: this
        // is the negative against losing it entirely, not only the all-tools render.
        let subsets = 0
        for (const distill of [false, true]) {
            for (const compressOn of [false, true]) {
                for (const prune of [false, true]) {
                    if (!distill && !compressOn && !prune) continue
                    subsets++
                    const rendered = renderSystemPrompt({
                        ...ALL_TOOLS,
                        distill,
                        compress: compressOn,
                        prune,
                    })
                    assert.ok(
                        rendered.includes("**Context management decisions are irreversible.**"),
                        `shared irreversibility renders for distill=${distill} compress=${compressOn} prune=${prune}`,
                    )
                }
            }
        }
        assert.equal(subsets, 7)
        // The compress-local restatements are retired, not kept as drifting second homes.
        assert.ok(!c.includes("Compress is *irreversible*"), "C-3 sentence 1 retired")
        assert.ok(
            !c.includes("Compression is **irreversible**. The summary permanently replaces the original."),
            "C-4 retired",
        )
        assert.ok(!c.includes("signal lost is *irreversible*"), "C-5 retired")
        // C-2: the capability claim CP-ctx-062 restored to **Anchors** (§11.1 C:17); the
        // CP-ctx-054 / CP-ctx-047 Block 11 wording it replaced is gone.
        assert.ok(c.includes("A trajectory-complete range consolidates cleanly around its anchors."), "C-2")
        assert.ok(
            !c.includes(
                "An anchor passes through any compress range while the eligible surrounding messages consolidate into your summary.",
            ),
            "C-2 retired wording",
        )
        assert.ok(
            !c.includes(
                "This is why a trajectory-complete delegation-heavy range can be compressed without promoting anything.",
            ),
            "superseded default-Task claim is absent",
        )
        // RE-PINNED by CP-ctx-063 C5a, then by CP-ctx-062 D03 (SF36): the must-carry-or-replace
        // OBLIGATION is stated on `content.summary`, the argument that discharges it, while the
        // positional FORM stays once on compress's description. The old :53 sentences are gone.
        assert.ok(
            src("lib/tools/compress.ts").includes(
                "Every block in the range must be carried or named in `replace`.",
            ),
            "C-9 obligation (D03)",
        )
        assert.ok(
            c.includes("To carry a block, end a line with `(bN)` where its text belongs."),
            "C-9 form (C)",
        )
        assert.ok(
            !c.includes("you **must** carry each in your summary or name it in `replace`"),
            "C-9 :53 retired",
        )
        assert.ok(
            !c.includes("The system validates that every block in the range is carried or replaced"),
            "C-9 :53 retired",
        )
    })
})

describe("CP-038 4.15.3 / 4.15.4 - prune.md (P-1) and extract-distill.md (E-1, E-4)", () => {
    it("P-1 scopes the deletion claim to the output's content", () => {
        const p = loadPrompt("prune-tool-spec")
        assert.ok(p.includes("a tool output's content"))
        // CP-ctx-062 §3.2 P keeps the stub effect and the whole-block effect distinct (§11.1 P:1).
        assert.ok(p.includes("leaving a stub"))
        assert.ok(p.includes("or removal of an eligible compressed block in full"))
        assert.ok(!p.includes("leaving a short stub in its place"), "retired P:1 wording")
        assert.ok(!p.includes("Removes tool outputs from context entirely"))
    })

    it("E-1: the re-refinement home, prune's participation included, is the shared prompt", () => {
        // CP-ctx-062 §11.1 ED:16-20: extract-distill no longer carries its own promote tutorial.
        // Re-refinement of managed content is homed once, in the promotion paragraph (S12), and
        // current fitness (S05) names prune's part: material with no signal the work ahead needs.
        const s = system()
        assert.ok(s.includes("Promote managed content when it warrants further refinement."), "S12")
        assert.ok(
            s.includes("refining it again — dropping what no longer serves — is genuine optimization"),
            "S05 re-refinement",
        )
        assert.ok(s.includes("prune material with no signal needed for the work ahead"), "S05 prune")
        const e = loadPrompt("extract-distill-tool-spec")
        assert.ok(!e.includes("or prune it when nothing does"), "retired ED tutorial")
        assert.ok(!e.includes("promote it back to eligible"), "retired ED tutorial")
    })

    it("E-4 removes the substring tier the runtime does not implement", () => {
        // CP-ctx-062 D07 moved the matching statement from the description to the `extractions`
        // argument: exact, then case-insensitive, within each target.
        const d = src("lib/tools/distill.ts")
        assert.ok(d.includes("Matching within each target is exact, then case-insensitive."))
        assert.ok(!d.includes("then substring"))
        const e = loadPrompt("extract-distill-tool-spec")
        assert.ok(!e.includes("then substring"))
        assert.ok(
            !e.includes("the system tries case-insensitive. Choose boundaries that"),
            "retired ED wording",
        )
    })

    it("RET: E-3's function word survives, at the shared home", () => {
        // CP-ctx-062 §11.1 ED:49-53 and C:36: the extract-distill-local "management is
        // irreversible" is retired, and the property is the shared sentence. A distill-only agent
        // must still receive it, so it is asserted on that render.
        const distillOnly = renderSystemPrompt({ ...ALL_TOOLS, compress: false, prune: false })
        assert.ok(distillOnly.includes("Context management decisions are irreversible."), "E-3")
        // Source wrapped as "management is\nirreversible"; normalize before asserting absence.
        const e = loadPrompt("extract-distill-tool-spec").replace(/\s+/g, " ")
        assert.ok(!e.includes("management is irreversible"), "retired ED wording")
    })
})

describe("CP-038 4.15.9 - compress argument-schema describes", () => {
    it("summary and preserve describes carry the settled text", () => {
        const s = src("lib/tools/compress.ts")
        // CP-ctx-062 D03 and D05 replaced both describes whole, so both are pinned byte-exact over
        // the WHOLE value. D03 calls **Summary quality**, keeps CP-ctx-063's guarded carry token,
        // and states the must-carry-or-replace obligation at the argument that discharges it.
        assert.ok(
            s.includes(
                "Replacement synthesis for the range's eligible content, per **Summary quality**; carries any block in the range whose (bN) ends a line. Every block in the range must be carried or named in `replace`.",
            ),
            "D03",
        )
        // D05 keeps CP-ctx-061 BLOCK 16's two constraints — the current-parent requirement and the
        // synchronous compound restriction — and names the whole-message ref as how a Task
        // callback is kept. The SELECTIVE sibling outcome BLOCK 16 corrected ("removed unless
        // protected from compression" omitted `preserve` as an independent basis) is now stated
        // once, on compress's **Anchors** section.
        assert.ok(
            s.includes(
                "Refs within the range to retain; each must resolve to a message still in the conversation. A message ref keeps the whole message, and is how a Task callback is kept; a synchronous tool-output compound ref keeps that output as an anchor (see **Anchors**).",
            ),
            "D05",
        )
        assert.ok(
            loadPrompt("compress-tool-spec").includes(
                "that message's other outputs remain compress candidates unless independently protected or preserved.",
            ),
            "independent siblings, at the Anchors home",
        )
        // The describes D03 and D05 replaced, each as its COMPLETE value (see the note below).
        assert.ok(
            !s.includes(
                "Complete technical summary replacing the range's eligible messages; carries any block in the range whose (bN) ends a line",
            ),
            "retired CP-ctx-063 C6 summary describe",
        )
        assert.ok(
            !s.includes(
                "Refs within the selected range to keep beside the summary. Each ref must resolve to a message still present in the conversation. A message ref keeps every part of that message; a synchronous tool-output compound ref keeps that output with its message's text and reasoning, while other outputs in the message remain compress candidates unless independently protected or preserved.",
            ),
            "retired CP-ctx-061 preserve describe",
        )
        assert.ok(
            !s.includes(
                "Refs within the range to keep beside the summary: a message ref keeps the whole message",
            ),
            "the retired describe must be gone, not merely supplemented",
        )
        // Negatives pin the COMPLETE emitted describe, not a fragment. 4.15.9's corpus governs
        // model-visible surfaces; a bare fragment also matches developer-facing source comments,
        // which are in no model channel and would make this assertion fail for the wrong reason.
        assert.ok(!s.includes("Complete technical summary replacing all content in range"))
        assert.ok(
            !s.includes(
                "Compound refs of tool outputs to preserve within the range \u2014 these survive alongside the summary",
            ),
        )
    })
})

describe("CP-038 4.15.8 - help surfaces and the SF6 channel split", () => {
    it("H-1: /icm help lists itself and states 3.x's undo scope, with v1's journal claims retired (C-27)", () => {
        const h = src("lib/commands/help.ts")
        assert.ok(h.includes("/icm help"))
        assert.ok(h.includes("/undo removes management (compress, prune, extract-distill, /icm sweep)"))
        assert.ok(h.includes("together with the message it is attached to; management attached to"))
        // v1's journal-era claims are false on 3.x, where Core's records carry undo (CP-ctx-074 2.12).
        for (const retired of ["coarse undo only", "journal-backed output revisions", "Full compaction retires",
            "no-commit path", "may keep source messages omitted"]) {
            assert.ok(!h.includes(retired), `help.ts must not claim: ${retired}`)
        }
    })

    it("H-1 claims no host-cleared restore report (corrected to as-built)", () => {
        // The approved PROPOSED block promised the restore would report OpenCode's
        // `[Old tool result content cleared]` literal. That check does not exist: there is no
        // restore result surface at all (undo is implicit via replay skip / commitSurvives),
        // and the literal appears only in overflow projection plus two intent comments.
        // Per the user ruling (accuracy is the only bar) the clause was corrected out.
        const h = src("lib/commands/help.ts")
        assert.ok(!h.includes("the restore says so"))
        assert.ok(!h.includes("Old tool result content cleared"))
        // Withdrawn earlier drafts stay withdrawn.
        assert.ok(!h.includes("closest available form"))
        assert.ok(!h.includes("one-time notice"))
    })

    it("channel split: user help omits shell-agent commands; shell USAGE omits slash commands", () => {
        const help = src("lib/commands/help.ts")
        const cli = src("lib/cli.ts")
        for (const shellOnly of ["init-management", "queue-clear", "context-status"]) {
            assert.ok(!help.includes(shellOnly), `help.ts must not advertise ${shellOnly}`)
        }
        assert.ok(!cli.includes("/icm "), "cli.ts USAGE must not advertise user slash commands")
        // SF6 positive control: the shell surface really does list its own commands, so the
        // negative above is discriminating rather than passing on an empty read.
        assert.ok(cli.includes("init-management"))
        assert.ok(cli.includes("context-status"))
    })
})

/**
 * §19 items 21 and 32 close here. Both rode on §4.15.5/§4.15.6's templates existing, which
 * they now do (`lib/tools/manage-rejects.ts`, `lib/commands/promote.ts`); the per-cause
 * discrimination those templates must show is proved by fixture in
 * `manage-reject-templates.test.ts`. What belongs HERE is the half that is a property of the
 * static corpus: the help channel's truthfulness, and the standing prose staying free of the
 * guidance that now lives at the failure moment.
 */
describe("CP-038 §19 item 21 - help surfaces truthful", () => {
    it("help.ts lists every user slash command in its ACTUAL syntax, with sweep's undo scope", () => {
        const h = src("lib/commands/help.ts")
        // The existing H-1 test asserts `/icm help` alone. "Actual syntax" is the operative
        // phrase in item 21: a help surface listing a command under a syntax the parser does
        // not accept is precisely the untruth this item exists to catch.
        for (const cmd of ["/icm help", "/icm context", "/icm stats", "/icm sweep [n]"]) {
            assert.ok(h.includes(cmd), `help.ts must list ${cmd}`)
        }
        // Sweep's timing, which distinguishes it from every queued operation; its undo scope is
        // H-1's (3.x binds a sweep to a row, so its undo is no longer coarse).
        assert.ok(h.includes("(applied immediately, not queued)"))
    })

    it("no surface claims a target is open to every tool", () => {
        // §2.11: "Result/error templates, stats, and commit all consume this one enum (§4.15);
        // never claim 'all tools applicable.'" The templates are matrix-derived now, so the
        // claim cannot be made truthfully by construction — this pins that no surface
        // reintroduces it as prose. Runs behind a positive control.
        const surfaces: Array<[string, string]> = [
            ["system", system()],
            ["prune-tool-spec", loadPrompt("prune-tool-spec")],
            ["extract-distill-tool-spec", loadPrompt("extract-distill-tool-spec")],
            ["compress-tool-spec", loadPrompt("compress-tool-spec")],
            ["help.ts", src("lib/commands/help.ts")],
            ["cli.ts", src("lib/cli.ts")],
            ["manage-rejects.ts", src("lib/tools/manage-rejects.ts")],
        ]
        assert.ok(
            surfaces.every(([, text]) => text.length > 100),
            "POSITIVE CONTROL: every surface loaded with real content",
        )
        for (const [name, text] of surfaces) {
            assert.ok(!text.includes("all tools applicable"), name)
            assert.ok(!text.includes("all tools apply"), name)
        }
    })
})

describe("CP-038 §19 item 32 - the tag stays matchable, the guidance stays at the failure moment", () => {
    it("E-2 NO CHANGE: standing prose carries no match guidance and no <icm-id>", () => {
        const e = loadPrompt("extract-distill-tool-spec")
        // E-2 proposed a standing-prose version of the match guidance and was WITHDRAWN in
        // favour of the failure-moment template (§4.15.6). An agent needs to know what to
        // match against when its match has just failed, not as background it read earlier.
        assert.ok(!e.includes("Match the text exactly as it appears in the output now"))
        // `<icm-id>` is request presentation (AM-4), never part of a body. Naming it in
        // standing prose would teach transform-layer internals to an agent with no decision
        // to make about it until an extraction actually misses.
        assert.ok(!e.includes("<icm-id>"))
        // POS: the tag itself legitimately survives here — it is what the agent's own managed
        // output is labelled with, and its presence is why the failure template can say the
        // tag is matchable. Without this the negatives above could pass on an empty read.
        // CP-ctx-062 §3.2 ED names it in the definition sentence.
        assert.ok(e.includes("managed content marked `[extract-distill output]`"))
    })

    it("the failure-moment template is the one that carries it", () => {
        const d = src("lib/tools/distill.ts")
        assert.ok(
            d.includes(
                "Match the text exactly as it appears in the output now \u2014 including the [extract-distill output] tag when present, not the trailing <icm-id> tag;",
            ),
        )
        // The superseded standalone sentences, which named a remedy but never said what to
        // match against.
        assert.ok(!d.includes('"Use more specific boundary strings."'))
        assert.ok(!d.includes('"Expand boundary strings with more surrounding context."'))
    })
})

describe("CP-038 4.15.10 - parity routes", () => {
    it("tool specs resolve through loadPrompt", () => {
        for (const key of ["compress-tool-spec", "prune-tool-spec", "extract-distill-tool-spec"]) {
            assert.ok(loadPrompt(key).length > 0, key)
        }
    })

    it("system base resolves through renderSystemPrompt", () => {
        assert.ok(system().length > 0)
    })

    it("mode-cyclic does NOT resolve through loadPrompt", () => {
        // 4.15.10's required negative: mode-cyclic reaches the prompt via MODE_CYCLIC and the
        // renderSystemPrompt suffix, never via loadPrompt. A future refactor that registers it
        // in PROMPTS would silently create a second route.
        assert.throws(() => loadPrompt("mode-cyclic"), /Prompt not found/)
    })

    it("mode isolation holds: optimize and cyclic renders differ", () => {
        const optimize = renderSystemPrompt(ALL_TOOLS)
        const cyclic = renderSystemPrompt({ ...ALL_TOOLS, modeOptimize: false })
        assert.notEqual(optimize, cyclic)
    })
})

/**
 * §19 item 31 closes here. Eleven of its thirteen negative-corpus literals were already
 * pinned by the NEG assertions above, each paired with a POS on the same surface. The two
 * below had no pin at all: both are absent from the generated corpus today, so the property
 * holds — but nothing stopped a future edit from reintroducing them silently, which is the
 * whole point of a negative corpus.
 *
 * These run corpus-WIDE rather than against one surface, because the property is "never
 * reaches the model", and the model receives the rendered system prompt plus the four tool
 * specs. A corpus-wide negative is worthless without proof the corpus is real, so the
 * positive control runs first: an empty or failed `loadPrompt` would otherwise satisfy every
 * negative here vacuously.
 */
describe("CP-038 §19 item 31 - the two unpinned negative-corpus literals", () => {
    const corpus = (): Array<[string, string]> => [
        ["system", system()],
        ["prune-tool-spec", loadPrompt("prune-tool-spec")],
        ["extract-distill-tool-spec", loadPrompt("extract-distill-tool-spec")],
        ["compress-tool-spec", loadPrompt("compress-tool-spec")],
        ["execute-management-tool-spec", loadPrompt("execute-management-tool-spec")],
    ]

    it("POSITIVE CONTROL: every surface loads with real content", () => {
        const surfaces = corpus()
        assert.equal(surfaces.length, 5)
        for (const [name, text] of surfaces) {
            assert.ok(text.length > 200, `${name} is empty or truncated`)
        }
        // A literal the contract REQUIRES to be present (§4.15's second schema anchor keeps
        // "irreversible" verbatim). If this ever fails, the negatives below prove nothing.
        assert.ok(surfaces.some(([, text]) => text.includes("irreversible")))
    })

    it("NEG: `hard-guarded` never reaches the model", () => {
        for (const [name, text] of corpus()) {
            assert.ok(!text.includes("hard-guarded"), `hard-guarded reached ${name}`)
        }
    })

    it("NEG: `still running` never reaches the model as a hardcoded literal", () => {
        for (const [name, text] of corpus()) {
            assert.ok(!text.includes("still running"), `still running reached ${name}`)
        }
    })
})
