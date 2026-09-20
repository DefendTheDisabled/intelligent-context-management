import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { renderSystemPrompt, loadPrompt, type ToolFlags } from "../lib/prompts/index"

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
 * Flags: rendered with every tool enabled. `system.md:12` (S-2's retained index line) sits
 * inside a <compress> conditional, so a compress-disabled render would vacuously pass its RET.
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
const S7 =
    "Prune removes a tool output's content, or an eligible block, when it carries no signal forward."
const S1 =
    "`preserve` keeps a message whole by its message ref. By a tool output's compound ref it keeps that output with its message's reasoning and text; the message's other tool outputs are removed unless protected from compression. A protected task return is kept the same way without your naming it: compression flows *around* it. To consolidate a finished Task-bearing message *into* the summary, `icm-cmd promote` it first, then compress."

describe("CP-038 4.15.1 - system.md (S-1, S-6, S-7)", () => {
    it("S-7 + S-1 land as ONE composed edit, S-7 immediately followed by S-1 byte-identical", () => {
        // The composition assertion 4.15.1 requires. S-7 rewrites the sentence that
        // immediately precedes the clause S-1 replaces; shipping either alone would leave
        // the other's match to fail. Asserting adjacency is what pins them as one edit.
        assert.ok(system().includes(`${S7} ${S1}`), "S-7 must be immediately followed by S-1")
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

    it("RET: the S-2..S-5 NO-CHANGE rulings survive", () => {
        const s = system()
        assert.ok(s.includes("Context management decisions are irreversible."), "S-5")
        assert.ok(s.includes("the same deliberation as any irreversible operation"), "S-3")
        assert.ok(s.includes("Replaces the raw sequence with your summary."), "S-2")
        assert.ok(s.includes("A compression replaces its whole range with your summary"), "S-4")
        // S-7 changed two words in this paragraph; the reach contrast four clauses earlier
        // is what makes `whole` non-load-bearing, so it must survive untouched.
        assert.ok(s.includes("Extract-distill works *inside* a tool output"), "S-7 reach contrast")
    })
})

describe("CP-038 4.15.2 + CP-ctx-048 - compress.md", () => {
    const compress = () => loadPrompt("compress-tool-spec")

    it("POS: every surviving proposed compress.md span landed", () => {
        const c = compress()
        assert.ok(c.includes("replacing the messages in the range"), "C-0")
        assert.ok(c.includes("identified by message or compressed-block IDs."), "C-8")
        assert.ok(c.includes("Protected anchors are retained"), "C-1 header")
        assert.ok(c.includes("keeping its message's reasoning and assistant text."), "C-1 retention unit")
        assert.ok(
            c.includes(
                "An anchor passes through any compress range while the eligible surrounding messages consolidate into your summary.",
            ),
            "C-2",
        )
        assert.ok(c.includes("are the anchors your summary consolidates around"), "C-3 surviving bullet")
        assert.ok(c.includes("where its text belongs"), "C-9")
        assert.ok(c.includes("boundary must resolve"), "C-10")
    })

    it("CP-ctx-048 removes the duplicate format rendering without losing prompt or schema homes", () => {
        const c = compress()
        assert.ok(!c.includes("THE FORMAT OF COMPRESS"))
        assert.ok(!c.includes("`topic`: Short label"))
        assert.ok(!c.includes("To preserve specific tool outputs within a range"))

        // Retained prompt method: protected anchors and compressed-block disposition remain taught.
        assert.ok(c.includes("Protected anchors are retained"))
        assert.ok(c.includes("When your compress range contains previously compressed blocks"))
        // RE-PINNED by CP-ctx-063 C5 — the carry form is now positional.
        assert.ok(c.includes("end a line with `(bN)` where its text belongs"))

        // Registered schema remains the argument-shape home; these are top-level siblings in source.
        const schema = src("lib/tools/compress.ts")
        assert.ok(schema.includes("content: tool.schema"))
        assert.ok(schema.includes("preserve: tool.schema"))
        assert.ok(schema.includes("replace: tool.schema"))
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

    it("RET: C-4/C-5 and the untouched neighbours survive", () => {
        const c = compress()
        assert.ok(c.includes("Compress is *irreversible*"), "C-3 sentence 1")
        assert.ok(
            c.includes("Compression is **irreversible**. The summary permanently replaces the original."),
            "C-4",
        )
        assert.ok(c.includes("signal lost is *irreversible*"), "C-5")
        assert.ok(
            c.includes(
                "An anchor passes through any compress range while the eligible surrounding messages consolidate into your summary.",
            ),
            "CP-ctx-054 C-2 rule, as amended by CP-ctx-047 Block 11",
        )
        assert.ok(
            !c.includes(
                "This is why a trajectory-complete delegation-heavy range can be compressed without promoting anything.",
            ),
            "superseded default-Task claim is absent",
        )
        // RE-PINNED by CP-ctx-063 C5a. C-9's ":53 NO CHANGE" premise is SUPERSEDED: under C1 a
        // *reference* is exactly what does NOT carry, so the sentence that told the agent to
        // "reference them ... using `(bN)` placeholders" had to go. Both halves of the line are
        // still pinned byte-present — only their text moved.
        //
        // NOTE: these two assertions are surfaces CP-ctx-063's §3 fixture census did not
        // enumerate; found during implementation and reported rather than silently fixed.
        assert.ok(c.includes("you **must** carry each in your summary or name it in `replace`"), "C-9 :53")
        assert.ok(
            c.includes("The system validates that every block in the range is carried or replaced"),
            "C-9 :53",
        )
    })
})

describe("CP-038 4.15.3 / 4.15.4 - prune.md (P-1) and extract-distill.md (E-1, E-4)", () => {
    it("P-1 scopes the deletion claim to the output's content", () => {
        const p = loadPrompt("prune-tool-spec")
        assert.ok(p.includes("a tool output's content"))
        assert.ok(p.includes("leaving a short stub in its place"))
        assert.ok(!p.includes("Removes tool outputs from context entirely"))
    })

    it("E-1 gives the re-refinement home prune's participation", () => {
        assert.ok(loadPrompt("extract-distill-tool-spec").includes("or prune it when nothing does"))
    })

    it("E-4 removes the substring tier the runtime does not implement", () => {
        const e = loadPrompt("extract-distill-tool-spec")
        assert.ok(e.includes("the system tries case-insensitive. Choose boundaries that"))
        assert.ok(!e.includes("then substring"))
    })

    it("RET: E-3's function word survives the E-4 edit", () => {
        // Source wraps as "management is\nirreversible"; normalize before asserting.
        const e = loadPrompt("extract-distill-tool-spec").replace(/\s+/g, " ")
        assert.ok(e.includes("management is irreversible"), "E-3")
    })
})

describe("CP-038 4.15.9 - compress argument-schema describes", () => {
    it("summary and preserve describes carry the settled text", () => {
        const s = src("lib/tools/compress.ts")
        // Behavior pin only: the deleted prose sentence was not byte-identical to this describe.
        assert.ok(s.includes("Complete technical summary replacing the range's eligible messages"))
        // CP-ctx-061 BLOCK 16 — the describe now states the current-parent requirement and the
        // SELECTIVE sibling outcome, which the retired text got backwards ("removed unless
        // protected from compression" omitted `preserve` as an independent basis).
        assert.ok(
            s.includes(
                "Refs within the selected range to keep beside the summary. Each ref must resolve to a message still present in the conversation. A message ref keeps every part of that message; a synchronous tool-output compound ref keeps that output with its message's text and reasoning, while other outputs in the message remain compress candidates unless independently protected or preserved.",
            ),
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
    it("H-1: /icm help lists itself, sweep's coarse-undo limit, and the grade-accurate undo consequence", () => {
        const h = src("lib/commands/help.ts")
        assert.ok(h.includes("/icm help"))
        assert.ok(h.includes("coarse undo only"))
        assert.ok(h.includes("journal-backed output revisions"))
        assert.ok(h.includes("ordinary compression created while this updated ICM is running"))
        assert.ok(h.includes("removes its summary and returns source messages"))
        assert.ok(h.includes("as OpenCode still holds them"))
        assert.ok(h.includes("degraded"))
        assert.ok(h.includes("no-commit path"))
        assert.ok(h.includes("may keep source messages omitted"))
        assert.ok(h.includes("Full compaction retires"))
        assert.ok(h.includes("undo history"))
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
        // Sweep's undo scope, which distinguishes it from every queued operation.
        assert.ok(h.includes("immediate; not queued; coarse undo only"))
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
        assert.ok(e.includes("tagged `[extract-distill output]`"))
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
