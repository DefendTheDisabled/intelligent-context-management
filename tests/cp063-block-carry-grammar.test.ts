/**
 * CP-ctx-063 — the compress block-carry grammar.
 *
 * THE DEFECT. `BLOCK_PLACEHOLDER_REGEX` scanned the whole authored summary with no positional
 * anchor, so ICM could not tell an INSTRUCTION to carry block 34 from an ordinary MENTION of
 * block 34 — and compress summaries, which are agents writing about their own management
 * history, mention blocks constantly. The outcome matrix was asymmetric in the worst possible
 * direction: one prose mention of an IN-RANGE block silently satisfied the carry disposition and
 * spliced that block's entire stored text into the middle of the agent's sentence; two mentions
 * were a hard error; any mention of an out-of-range block was a hard error.
 *
 * THE MEASUREMENT, not a guess. A scan of the whole plain context-snapshot corpus — 58,379
 * snapshots, 32.09 GiB, 656 distinct compress calls — found 92 `(bN)` occurrences across 50
 * calls. Of the 49 occurrences in ACCEPTED calls, 48 END THEIR LINE and none sits inside a code
 * span; of the 37 in calls rejected on a placeholder arm, 30 sit inside running prose. 25 of 656
 * calls (3.8%) — exactly half of the calls that wrote a `(bN)` at all — were rejected by this
 * grammar. Line-final rescues 21 of those 25 and breaks 0 of the 20 completed calls.
 *
 * WHAT IS PINNED HERE, and the boundary that matters: the rule is POSITIONAL ONLY. ICM performs
 * no Markdown analysis. An inline code span is handled INCIDENTALLY — `` `(b34)` `` is ignored
 * because the closing backtick is non-whitespace, not because ICM recognises code — while a bare
 * marker ending a line inside a fence or a block quote IS still a directive. That residual is
 * pinned as a directive below, deliberately: these tests record the boundary as a measured fact,
 * not as an endorsement. If a future change adds structural awareness, they are the tests that
 * must consciously flip.
 *
 * Every negative carries a fixture-precondition guard through the same instrument, so a
 * malformed fixture fails as a FIXTURE rather than as a defect, and every absence assertion is
 * paired with a positive control on the same axis.
 */
import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Logger, flushLogs, __resetSessionLogState } from "../lib/logger.js"
import { resetLogRootForTests } from "../lib/log-root.js"
import {
    renderSystemPrompt,
    renderResetPrompt,
    loadPrompt,
    type ToolFlags,
} from "../lib/prompts/index"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import { createCompressTool } from "./kernel-tool-context.js"
import {
    parseBlockPlaceholders,
    validateSummaryPlaceholders,
    injectBlockPlaceholders,
    resolveBoundaryIds,
} from "../lib/tools/compress-utils.js"

// ===========================================================================
// Shared fixture helpers
// ===========================================================================

const blockMap = (...ids: number[]): Map<number, any> => {
    const m = new Map<number, any>()
    for (const id of ids) {
        m.set(id, { blockId: id, anchorMessageId: `m${id}`, summary: `BODY-${id}` })
    }
    return m
}

/**
 * FIXTURE GUARD instrument: the bytes that actually follow a marker on the marker's own line,
 * read out of the fixture itself. Every anchoring assertion below states its own premise
 * through this, so a fixture whose marker is not where the test claims fails as a fixture.
 */
function tailAfter(summary: string, marker: string): string {
    const at = summary.indexOf(marker)
    assert.notEqual(at, -1, `FIXTURE GUARD: ${marker} is present in the fixture`)
    const from = at + marker.length
    const nl = summary.indexOf("\n", from)
    return summary.slice(from, nl === -1 ? summary.length : nl)
}

const ids = (summary: string): number[] => parseBlockPlaceholders(summary).map((p) => p.blockId)

/**
 * Premise for a NEGATIVE fixture: the marker is PRESENT, and non-whitespace follows it on its
 * line. Both halves are load-bearing. Without the presence half, a fixture whose marker was
 * accidentally deleted still yields "zero directives" and still earns the same refusal — the
 * test passes for the wrong reason and stops being a statement about POSITION at all. That is
 * the gap the audit found in the corpus and producer negatives.
 */
function assertMidLineMarker(summary: string, marker: string): void {
    assert.ok(summary.includes(marker), `FIXTURE GUARD: ${marker} is present in the fixture`)
    assert.notEqual(
        tailAfter(summary, marker).trim(),
        "",
        `FIXTURE GUARD: non-whitespace follows ${marker} on its line`,
    )
}

// ===========================================================================
// C1 — a carry instruction must END ITS LINE
// ===========================================================================

describe("CP-ctx-063 C1 — POSITIVE: a marker that ends its line is still a directive", () => {
    const cases: Array<[string, string]> = [
        ["alone on its own line", "opening paragraph\n(b1)\nclosing paragraph"],
        ["alone with leading indentation", "opening paragraph\n    (b1)\nclosing paragraph"],
        ["after a colon at line end", "carried forward: (b1)\nand the work continued"],
        ["with trailing spaces before the newline", "carried forward: (b1)   \nand on"],
        ["as the final characters, with no trailing newline", "everything above, then (b1)"],
        ["as the only content of a Markdown list item", "- (b1)\n- the next item"],
    ]

    for (const [label, summary] of cases) {
        it(`${label} — parses as one directive`, () => {
            assert.equal(
                tailAfter(summary, "(b1)").trim(),
                "",
                "FIXTURE GUARD: nothing but whitespace follows the marker on its line",
            )
            assert.deepEqual(ids(summary), [1], label)
        })
    }

    it("the recorded offsets are unchanged — C1 filters WHICH matches are kept, never where they sit", () => {
        // `injectBlockPlaceholders` and `authoredBodyWithoutPlaceholders` both slice on these,
        // so a change here would move the splice rather than merely admit or refuse it.
        const summary = "carried forward: (b1)\nand on"
        const [only] = parseBlockPlaceholders(summary)
        assert.equal(only.raw, "(b1)")
        assert.equal(summary.slice(only.startIndex, only.endIndex), "(b1)")
    })
})

describe("CP-ctx-063 C1 — NEGATIVE: anywhere else on a line, the same characters are prose", () => {
    const cases: Array<[string, string, string]> = [
        [
            "mid-sentence",
            "the earlier evidence is retained in (b4). All work remained uncommitted.",
            "(b4)",
        ],
        ["followed by a period at line end", "the architecture is summarized in (b7).", "(b7)"],
        ["inside a code span, mid-line", "the `(b1)` marker is what carries a block", "(b1)"],
        [
            "inside a code span AT line end — the closing backtick is non-whitespace",
            "the marker to use is `(b1)`",
            "(b1)",
        ],
    ]

    for (const [label, summary, marker] of cases) {
        it(`${label} — parses as ZERO directives`, () => {
            assert.notEqual(
                tailAfter(summary, marker).trim(),
                "",
                "FIXTURE GUARD: non-whitespace genuinely follows the marker on its line",
            )
            assert.deepEqual(ids(summary), [], label)
        })
    }

    it("two markers on one line: only the second can end it, and only the second is a directive", () => {
        const summary = "compare (b1) against (b2)"
        assert.notEqual(tailAfter(summary, "(b1)").trim(), "", "FIXTURE GUARD: text follows the first")
        assert.equal(tailAfter(summary, "(b2)").trim(), "", "FIXTURE GUARD: nothing follows the second")
        assert.deepEqual(
            ids(summary),
            [2],
            "the first is prose about a block; the second is an instruction",
        )
    })

    it("CONTROL: the same characters in the same summary DO carry once they end a line", () => {
        // Without this the negatives above would pass equally against a parser that had stopped
        // recognising `(bN)` at all.
        assert.deepEqual(ids("the `(b1)` marker is what carries a block"), [])
        assert.deepEqual(ids("the marker to use is:\n(b1)"), [1])
    })
})

describe("CP-ctx-063 C1 — the RESIDUAL, pinned as a directive so the boundary is explicit", () => {
    // These record that the predicate is POSITIONAL and that ICM parses no Markdown. The
    // outcome is accepted, not endorsed: a line-final `(bN)` naming an in-range block is read as
    // a carry regardless of what surrounds it. Zero occurrences in the 92 observed, and it fails
    // loudly whenever the named block is out of range — which is the common case. Detecting it
    // would require the Markdown parser this design declines to add.
    //
    // The bound is CORPUS-CONDITIONAL: it is measured on agent management summaries, which
    // rarely quote outside material at length. A document-heavy workload would raise it.
    it("a bare marker ending its line inside a fenced code block IS a directive", () => {
        assert.deepEqual(ids("before\n```\n(b3)\n```\nafter"), [3])
    })

    it("a bare marker ending its line inside a block quote IS a directive", () => {
        assert.deepEqual(ids("before\n> (b3)\nafter"), [3])
    })
})

describe("CP-ctx-063 C1 — line endings", () => {
    it("CRLF and LF summaries yield identical placeholder sets", () => {
        // `rest` runs to the next `\n`, so a CRLF file leaves a trailing `\r` that `.trim()`
        // removes. FIXTURE GUARD first: the two fixtures must genuinely differ in bytes, or
        // this passes vacuously.
        const lf = "carried forward: (b1)\nand on"
        const crlf = "carried forward: (b1)\r\nand on"
        assert.notEqual(lf, crlf, "FIXTURE GUARD: the two fixtures differ in bytes")
        assert.deepEqual(parseBlockPlaceholders(crlf), parseBlockPlaceholders(lf))
        assert.deepEqual(ids(crlf), [1])
    })

    it("a bare CR before the newline does not defeat the rule either", () => {
        assert.deepEqual(ids("carried forward: (b1)\t \r\nand on"), [1])
    })
})

// ===========================================================================
// C1 — the field fixtures, verbatim from the corpus
// ===========================================================================

describe("CP-ctx-063 C1 — corpus fixtures, verbatim", () => {
    it("the anchor incident's code-span prose yields ZERO directives", () => {
        // a field session, 2026-09-19T23:27:50Z, range msg1071→msg1103. Both
        // blocks were outside the range, so it was rejected with
        // `Invalid block placeholders for selected range: (b34), (b35)` — three days after
        // CP-ctx-060 §16 recorded this class as removed.
        const summary = "the session carried `(b34)`/`(b35)` placeholders into the summary"
        // BOTH markers are guarded: the incident's whole point is that two out-of-range blocks
        // were named, and a fixture that silently lost `(b35)` would still yield zero directives.
        assertMidLineMarker(summary, "(b34)")
        assertMidLineMarker(summary, "(b35)")
        assert.deepEqual(ids(summary), [])
    })

    it("`call_FUKRX3o`'s prose reference yields ZERO, then rejects by the unhandled-block arm", () => {
        // The SILENT-CORRUPTION case, and the one completed call C1 deliberately breaks: it was
        // ACCEPTED and staged with block 4's whole stored text compiled into the middle of that
        // sentence. It now fails loudly instead.
        const summary =
            "The earlier evidence are retained in (b4). All work remained uncommitted at a69608d."
        // Without this premise the test would pass identically if `(b4)` were deleted from the
        // fixture: no marker also yields zero directives and the same arm-e refusal.
        assertMidLineMarker(summary, "(b4)")
        assert.deepEqual(ids(summary), [], "a reference, not an instruction")
        assert.throws(
            () => validateSummaryPlaceholders(parseBlockPlaceholders(summary), [4], blockMap(4), []),
            /neither carried nor replaced/,
            "the silent branch becomes a legible refusal",
        )
    })

    it("`call_chMZOIw`'s genuine line-final carry still carries", () => {
        // This is why the rule is line-final rather than the stricter alone-on-its-line: this
        // form is a real carry agents write, and the stricter rule rescues no additional call.
        const summary = "Prior architecture, carried forward: (b4)\nAfter that block, the work moved on."
        assert.deepEqual(ids(summary), [4])
        const injected = injectBlockPlaceholders(
            summary,
            parseBlockPlaceholders(summary),
            blockMap(4),
            [],
        )
        assert.match(injected.expandedSummary, /BODY-4/)
        assert.deepEqual(injected.consumedBlockIds, [4])
    })
})

// ===========================================================================
// C1 — negative controls: the four line-anchored genuine errors must STILL reject
// ===========================================================================

describe("CP-ctx-063 C1 — genuine authoring errors still reject", () => {
    it("an in-range block left with no disposition", () => {
        assert.throws(
            () =>
                validateSummaryPlaceholders(
                    parseBlockPlaceholders("a summary naming nothing"),
                    [3],
                    blockMap(3),
                    [],
                ),
            /neither carried nor replaced/,
        )
    })

    it("line-anchored markers naming out-of-range blocks", () => {
        const summary = "(b1)\n(b34)\n(b35)"
        assert.deepEqual(ids(summary), [1, 34, 35], "FIXTURE GUARD: all three are line-final")
        assert.throws(
            () =>
                validateSummaryPlaceholders(
                    parseBlockPlaceholders(summary),
                    [1],
                    blockMap(1, 34, 35),
                    [],
                ),
            /outside the selected range/,
        )
    })

    it("a block both carried and replaced", () => {
        assert.throws(
            () => validateSummaryPlaceholders(parseBlockPlaceholders("(b3)"), [3], blockMap(3), [3]),
            /both carried and replaced/,
        )
    })

    it("the same block carried twice, on separate lines", () => {
        const summary = "first mention:\n(b3)\nsecond mention:\n(b3)"
        assert.deepEqual(ids(summary), [3, 3], "FIXTURE GUARD: both are line-final directives")
        assert.throws(
            () => validateSummaryPlaceholders(parseBlockPlaceholders(summary), [3], blockMap(3), []),
            /more than once/,
        )
    })
})

// ===========================================================================
// C2 — `{block_N}` is retired
// ===========================================================================

describe("CP-ctx-063 C2 — the retired alternative captures nothing", () => {
    it("`{block_N}` yields zero placeholders mid-line and line-final alike", () => {
        assert.deepEqual(parseBlockPlaceholders("x {block_1} y"), [])
        assert.deepEqual(parseBlockPlaceholders("{block_1}"), [])
        assert.deepEqual(parseBlockPlaceholders("carried here:\n{block_1}"), [])
    })

    it("CONTROL: the surviving form in the same positions DOES parse", () => {
        assert.deepEqual(ids("carried here:\n(b1)"), [1])
    })
})

// ===========================================================================
// C3 — the eight arm clauses, and the frame
//
// Each fixture below is constructed to fire EXACTLY ONE arm, so a byte-exact assertion on the
// whole message attributes to that arm and to nothing else. The assertions are full strings
// rather than fragments because these are model-visible text: a fragment would pass against a
// string that had silently grown a second sentence, and one of these (arm e) is a licensed home
// of the line-final rule.
//
// REFERENCE FORM is the axis that made the old text wrong. An arm naming a block the agent did
// NOT mark renders the bare ref `bN`; only an arm naming a marker the agent DID write renders
// `(bN)`. The old `Block not handled: (b4)` showed marker syntax for a block that had no marker
// — telling the agent it had written something it never wrote.
// ===========================================================================

describe("CP-ctx-063 C3 — each arm's exact framed text", () => {
    const framed = (
        label: string,
        call: () => void,
        expected: string,
    ): void => {
        it(label, () => {
            assert.throws(call, (error: Error) => {
                assert.equal(error.message, expected)
                return true
            })
        })
    }

    framed(
        "arm a — replace names a block twice (bare ref)",
        () => validateSummaryPlaceholders(parseBlockPlaceholders(""), [1], blockMap(1), [1, 1]),
        "Compress failed: replace names blocks more than once: b1. Name each block once. This call staged nothing and did not change your queue.",
    )

    framed(
        "arm b — replace names a nonexistent block (bare ref)",
        () => validateSummaryPlaceholders(parseBlockPlaceholders(""), [], blockMap(1), [42]),
        "Compress failed: replace names blocks that do not exist in this conversation: b42. Use block IDs visible in context. This call staged nothing and did not change your queue.",
    )

    framed(
        "arm c — replace names a block outside the range (bare ref)",
        () => validateSummaryPlaceholders(parseBlockPlaceholders(""), [], blockMap(7), [7]),
        "Compress failed: replace names blocks outside the selected range: b7. Replace only blocks the range contains, or widen the range to include them. This call staged nothing and did not change your queue.",
    )

    framed(
        "arm d — both dispositions on one block (marker ref: the agent DID write it)",
        () => validateSummaryPlaceholders(parseBlockPlaceholders("(b1)"), [1], blockMap(1), [1]),
        "Compress failed: blocks are both carried and replaced: (b1). Choose one disposition for each. This call staged nothing and did not change your queue.",
    )

    framed(
        "arm e — an in-range block with no disposition (bare ref, and the rule's token)",
        () => validateSummaryPlaceholders(parseBlockPlaceholders("no marker"), [4], blockMap(4), []),
        "Compress failed: blocks in the range are neither carried nor replaced: b4. Carry each by ending a line with (bN) where its text belongs, or name it in replace. This call staged nothing and did not change your queue.",
    )

    framed(
        "arm f — the summary carries a nonexistent block (marker ref)",
        () => validateSummaryPlaceholders(parseBlockPlaceholders("(b42)"), [42], blockMap(), []),
        "Compress failed: your summary carries blocks that do not exist in this conversation: (b42). Use block IDs visible in context. This call staged nothing and did not change your queue.",
    )

    framed(
        "arm g — the summary carries out-of-range blocks (marker ref; the anchor incident)",
        () => validateSummaryPlaceholders(parseBlockPlaceholders("(b34)\n(b35)"), [], blockMap(34, 35), []),
        "Compress failed: your summary carries blocks outside the selected range: (b34), (b35). Carry only blocks the range contains, or widen the range to include them. This call staged nothing and did not change your queue.",
    )

    framed(
        "arm h — the summary carries one block twice (marker ref)",
        () => validateSummaryPlaceholders(parseBlockPlaceholders("(b3)\n(b3)"), [3], blockMap(3), []),
        "Compress failed: your summary carries blocks more than once: (b3). Carry each once, where its text belongs. This call staged nothing and did not change your queue.",
    )
})

describe("CP-ctx-063 C3 — the assembled renderings, at both cardinalities", () => {
    // The observed `Invalid` + `Duplicate` pairing on one block, which is what forced the frame
    // to the assembler: a per-arm frame would repeat BOTH the prefix and the suffix on every
    // line of this refusal.
    const twoIssues = (): void => {
        validateSummaryPlaceholders(parseBlockPlaceholders("(b2)\n(b2)"), [], blockMap(2), [])
    }

    it("two issues render as prefix, newline, `- `-prefixed clauses, newline, suffix", () => {
        assert.throws(twoIssues, (error: Error) => {
            assert.equal(
                error.message,
                "Compress failed:\n" +
                    "- your summary carries blocks outside the selected range: (b2). Carry only blocks the range contains, or widen the range to include them.\n" +
                    "- your summary carries blocks more than once: (b2). Carry each once, where its text belongs.\n" +
                    "This call staged nothing and did not change your queue.",
            )
            return true
        })
    })

    it("the frame appears EXACTLY ONCE in a two-arm refusal — the defect the relocation prevents", () => {
        assert.throws(twoIssues, (error: Error) => {
            const prefixes = error.message.split("Compress failed:").length - 1
            const suffixes = error.message.split("This call staged nothing and did not change your queue.").length - 1
            assert.equal(prefixes, 1, "one prefix, not one per clause")
            assert.equal(suffixes, 1, "one suffix, not one per clause")
            // FIXTURE GUARD: two clauses genuinely rendered, or "exactly once" is vacuous.
            assert.equal(error.message.split("\n- ").length - 1, 2, "two clauses are present")
            return true
        })
    })

    it("one issue renders SPACE-separated on a single line, with no `- ` bullet", () => {
        assert.throws(
            () => validateSummaryPlaceholders(parseBlockPlaceholders("no marker"), [4], blockMap(4), []),
            (error: Error) => {
                assert.doesNotMatch(error.message, /\n/, "a single issue stays on one line")
                assert.doesNotMatch(error.message, /- /, "and carries no bullet")
                return true
            },
        )
    })
})

// ===========================================================================
// C5 / C5a / C5b — the prompt surfaces, and C6's schema description
//
// These assert the GENERATED corpus, because that is what the model receives: `compress.md` IS
// the compress tool description (`compress.ts:85`), so it ships in EVERY provider request and an
// un-regenerated edit ships nothing.
// ===========================================================================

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

const compressSpec = (): string => loadPrompt("compress-tool-spec")

// CP-ctx-062 §3.4 D03 replaced CP-063's C6 value: it calls **Summary quality**, keeps CP-063's
// guarded carry token byte-exact (the single-home guard's K2), and states the must-carry-or-
// replace obligation at the argument that discharges it.
const SCHEMA_SUMMARY_DESCRIPTION =
    "Replacement synthesis for the range's eligible content, per **Summary quality**; carries any block in the range whose (bN) ends a line. Every block in the range must be carried or named in `replace`."

describe("CP-ctx-063 C5 / C5a / C5b — compress.md", () => {
    it("C5 — compress.md is the single home of the carry rule, pinned byte-exact (CP-ctx-062 C)", () => {
        // CP-ctx-062 §3.2 C reduced the description to its definition, this rule and **Anchors**.
        // The rule keeps CP-063's guarded token byte-exact and is still stated ONCE, here; the
        // single-home guard below needed no change to recognise it (K1).
        const c = compressSpec()
        assert.ok(
            c.includes(
                "To carry a block, end a line with `(bN)` where its text belongs. Anywhere else on a " +
                    "line, `(bN)` is ordinary prose \u2014 a block can be mentioned without carrying it.",
            ),
        )
        // The CP-063 sentence it replaces is gone, not kept beside it as a second statement.
        assert.ok(!c.includes("A block is already dense, deliberately curated text"))
    })

    it("C5a — the OBLIGATION is stated on `content.summary` (D03), and never says *reference*", () => {
        // CP-ctx-062 §3.4 D03 moved the must-carry-or-replace obligation from compress.md:53 to
        // the argument that discharges it; the form rule stays homed in C (C5 above), and the
        // system's validation is the refusal arms' job (C3), not standing prose.
        const source = readFileSync(new URL("../lib/tools/compress.ts", import.meta.url), "utf8")
        assert.ok(source.includes("Every block in the range must be carried or named in `replace`."))
        const c = compressSpec()
        assert.ok(!c.includes("you **must** carry each in your summary or name it in `replace`"))
        // Under C1 a *reference* is exactly what does NOT carry, which is why this had to go.
        assert.ok(!c.includes("reference them in your summary"))
    })

    it("C5b — the Recovery section is CUT whole; each refusal now carries its own recovery", () => {
        const c = compressSpec()
        // It was keyed on the literal "Block not handled", which C3 deletes — a recovery entry
        // keyed to a string the same CP removes is dead text shipped in every request.
        assert.ok(!c.includes("Block not handled"))
        // CP-ctx-062 §11.1 (C:59–60) cut the other two bullets: the runtime refusal owns the cause
        // and fix at the failure moment, the schema owns the contract. The positives below keep
        // that from being a silent loss — each bullet's recovery is asserted in the refusal that
        // now ships it.
        assert.ok(!c.includes("### Recovery"))
        assert.ok(!c.includes("\"Invalid ID\""))
        assert.ok(!c.includes("\"ID not found\""))
        const utils = readFileSync(new URL("../lib/tools/compress-utils.ts", import.meta.url), "utf8")
        // "Invalid ID" → the malformed-boundary refusal names both accepted forms.
        assert.ok(utils.includes("startId is invalid. Use an injected message ID (msgNNNN) or block ID (bN)."))
        assert.ok(utils.includes("endId is invalid. Use an injected message ID (msgNNNN) or block ID (bN)."))
        // "ID not found" → the unavailable-boundary refusal points at the IDs visible in context.
        assert.ok(
            utils.includes(
                "is not available in the current conversation context. Choose an injected ID visible in context.",
            ),
        )
    })

    it("the retired *placeholder* vocabulary is gone from compress.md", () => {
        assert.ok(!compressSpec().toLowerCase().includes("placeholder"))
    })

    it("queue-result's staged-overlap guidance says CARRYING, not referencing", () => {
        // Audit SHOULD-FIX 1. `STAGED_COMPRESS_OVERLAP_GUIDANCE` is thrown at `queue-result.ts:252`,
        // so it is model-visible, and it was the ONE surviving instance of the retired vocabulary
        // in shipped text. Under C1 a *reference* is exactly what does not carry, so an agent
        // following it literally wrote a prose mention, left the block undisposed and earned
        // arm e. CP §3 listed this file:line as a read-only check surface with the criterion
        // "verify none implies free-position carry"; it failed that criterion.
        const source = readFileSync(new URL("../lib/tools/queue-result.ts", import.meta.url), "utf8")
        assert.ok(source.includes("compress the combined region carrying (bN)"))
        assert.ok(!source.includes("region referencing (bN)"), "the retired verb is gone")
    })

    it("C6 — the schema description ships exactly the pinned bytes", () => {
        const source = readFileSync(new URL("../lib/tools/compress.ts", import.meta.url), "utf8")
        assert.ok(source.includes(SCHEMA_SUMMARY_DESCRIPTION))
        // `in the range` is the v0.6 scope fix: the unscoped form claimed the system carries ANY
        // line-final block, which is false at the boundary — arm g refuses an out-of-range one.
        assert.ok(!source.includes("carries any block you name with (bN)"))
    })
})

// ===========================================================================
// The SINGLE-HOME invariant — a regression guard for the defect v0.4 shipped
//
// v0.4 of this CP stated the carry rule in FIVE places in THREE formulations, two of them the
// stricter "on its own line" rule C1 explicitly rejects — so two shipped strings would have
// taught behaviour the code does not implement. Nothing in the suite could have caught that: a
// normal test does not detect strings that merely contradict one another.
//
// The invariant adopted: ONE token for the rule — *end(s) a line with `(bN)`* — homed at
// `compress.md:55`, CALLED by the schema description and by arm e, and stated nowhere else.
//
// THE CORPUS IS FAITHFUL BY TWO DIFFERENT MECHANISMS, and a future author extending it needs to
// know which one a given entry relies on:
//
//   1. DRIVEN AT RUNTIME - the eight prompt surfaces come through the real loaders and the eight
//      arm clauses through the real validator, so what is scanned is literally what ships.
//   2. SOURCE-SCANNED, comments excluded - the schema description and every other model-visible
//      compress/queue refusal are read from their source files with comment lines filtered out.
//      This is not runtime-driven, and saying so matters: the exclusion is what keeps
//      developer-facing prose (which is in no model channel, and which legitimately discusses
//      the rule - these very docblocks do) from contaminating the count.
//
// The schema description additionally holds by a third route: it is carried here as a literal
// and pinned byte-for-byte against `compress.ts` by the C6 test, so a drifted literal fails
// there rather than silently weakening the scan here.
// ===========================================================================

describe("CP-ctx-063 — the single-home invariant", () => {
    // MARKER-ANCHORED PROXIMITY, not a phrasing match.
    //
    // The governing property is "does this surface teach POSITION". A phrase list can only
    // recognise wordings someone anticipated, so it fails OPEN on the unanticipated fourth
    // statement - which is the only thing a guard for this defect class exists to catch. The
    // previous regex was measured against ten realistic alternatives and missed nine, including
    // `ends its line`, the phrasing THIS FILE's own docblocks already use three lines above the
    // code. It also false-positived on `can end a line of inquiry`, prose stating no rule.
    //
    // This fails CLOSED instead: any `(bN)`-shaped marker sharing a line with the word `line`.
    // The marker alternation covers the rendered forms an agent sees (`(b1)`, `(bN)`) AND the
    // TEMPLATE form the error strings are written in (`(b${blockId})`) - without that third
    // branch the compress.ts surfaces would be scanned but unscannable, which is precisely the
    // near-miss the audit named.
    const MARKER = /\(b(?:\d+|N|\$\{[^}]*\})\)/
    const ruleLines = (text: string): string[] =>
        text.split("\n").filter((l) => MARKER.test(l) && /\bline\b/i.test(l))

    const fire = (call: () => void): string => {
        try {
            call()
            return ""
        } catch (error) {
            return (error as Error).message
        }
    }

    const armClauses = (): string[] => [
        fire(() => validateSummaryPlaceholders(parseBlockPlaceholders(""), [1], blockMap(1), [1, 1])),
        fire(() => validateSummaryPlaceholders(parseBlockPlaceholders(""), [], blockMap(1), [42])),
        fire(() => validateSummaryPlaceholders(parseBlockPlaceholders(""), [], blockMap(7), [7])),
        fire(() => validateSummaryPlaceholders(parseBlockPlaceholders("(b1)"), [1], blockMap(1), [1])),
        fire(() => validateSummaryPlaceholders(parseBlockPlaceholders("no marker"), [4], blockMap(4), [])),
        fire(() => validateSummaryPlaceholders(parseBlockPlaceholders("(b42)"), [42], blockMap(), [])),
        fire(() => validateSummaryPlaceholders(parseBlockPlaceholders("(b34)"), [], blockMap(34), [])),
        fire(() => validateSummaryPlaceholders(parseBlockPlaceholders("(b3)\n(b3)"), [3], blockMap(3), [])),
    ]

    /**
     * Non-comment lines of a shipped source file - the surface its model-visible refusal strings
     * are DEFINED on. Comments are excluded deliberately: developer-facing prose legitimately
     * discusses the rule (this file's own docblocks do, at length), and scanning it would make
     * the guard fire on documentation instead of on shipped text.
     */
    const sourceStrings = (relPath: string): string =>
        readFileSync(new URL(`../lib/${relPath}`, import.meta.url), "utf8")
            .split("\n")
            .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
            .join("\n")

    const corpus = (): Array<[string, string]> => [
        // All EIGHT shipped prompt files. `renderSystemPrompt` selects mode-optimize OR
        // mode-cyclic through one ternary (`prompts/index.ts:124`), so a single render can never
        // reach both - and cyclic is a DEPLOYED mode running the same compress machinery, so a
        // rule statement added there would ship unguarded. `reset.md` is a separate export that
        // is not in the PROMPTS map at all.
        ["system (mode-optimize)", renderSystemPrompt(ALL_TOOLS)],
        ["system (mode-cyclic)", renderSystemPrompt({ ...ALL_TOOLS, modeOptimize: false })],
        ["reset", renderResetPrompt()],
        ["compress-tool-spec", compressSpec()],
        ["prune-tool-spec", loadPrompt("prune-tool-spec")],
        ["extract-distill-tool-spec", loadPrompt("extract-distill-tool-spec")],
        ["execute-management-tool-spec", loadPrompt("execute-management-tool-spec")],
        ["content.summary schema description", SCHEMA_SUMMARY_DESCRIPTION],
        ...armClauses().map((message, i) => [`arm ${"abcdefgh"[i]}`, message] as [string, string]),
        // Every OTHER model-visible compress/queue refusal, scanned from SOURCE rather than
        // hand-copied, so the guard runs against current bytes and drift cannot slip past a
        // stale sample. `compress.ts` is the file carrying the surface v0.4 nearly appended the
        // rejected formulation to - the gap that made the old guard miss its own near-miss.
        ["compress.ts (source strings)", sourceStrings("tools/compress.ts")],
        ["compress-utils.ts (source strings)", sourceStrings("tools/compress-utils.ts")],
        ["queue-result.ts (source strings)", sourceStrings("tools/queue-result.ts")],
    ]

    it("POSITIVE CONTROL: every surface in the corpus is real and non-empty", () => {
        // Without this, both assertions below would pass vacuously against an empty corpus.
        const all = corpus()
        assert.equal(
            all.length,
            19,
            "8 prompt surfaces, 1 schema description, 8 arm clauses, 3 source files",
        )
        for (const [name, text] of all) {
            assert.ok(text.length > 20, `${name} is empty or failed to load`)
        }

        // DISCRIMINATION: the two system renders must genuinely differ, or the mode-cyclic entry
        // is a duplicate of mode-optimize and covers nothing. This is the check that proves the
        // corpus gap is actually closed rather than nominally listed.
        const optimize = all.find(([n]) => n === "system (mode-optimize)")![1]
        const cyclic = all.find(([n]) => n === "system (mode-cyclic)")![1]
        assert.notEqual(optimize, cyclic, "the mode ternary really did select a different body")
    })

    it("the carry rule is stated at exactly the FIVE expected entries, and nowhere else", () => {
        // SURFACES, not occurrences. `compress.md:55` legitimately carries a marker beside the
        // word `line` TWICE - once stating the rule, once granting the mention affordance - and
        // a markdown paragraph is a single line, so an occurrence count would either miscount it
        // or force the sentence to be split for the guard's convenience.
        //
        // FIVE entries, THREE statements. The three model-visible homes are `compress.md:55`,
        // the `content.summary` schema description, and arm e. The other two entries are the
        // SOURCE FILES THOSE LAST TWO ARE DEFINED IN - `compress-utils.ts` defines arm e,
        // `compress.ts` defines the schema description - so each is the same statement seen a
        // second time through the source lens, not a fourth and fifth home.
        //
        // That redundancy is the deliberate price of scanning those files WHOLE. Scanning them
        // whole is what lets the guard cover every other refusal string they contain, including
        // `compress.ts`'s eligibility refusal - the exact surface v0.4 nearly appended the
        // rejected formulation to, and the one the previous corpus could not see at all.
        // Allowlisted by STATEMENT, not by surface. Allowlisting a whole surface was the first
        // shape of this guard and it was too coarse: `compress.ts` has to be on any surface-level
        // allowlist because it DEFINES the schema description, and that entry would then excuse
        // any further positional statement added anywhere else in the same file - including at
        // the eligibility refusal, the exact near-miss surface. Verified by falsification: with
        // v0.4's wording re-committed there, the surface-allowlisted form did not fire.
        //
        // Matching each flagged LINE against the three genuine statements removes that shelter.
        // A new statement fails because its line matches none of them, wherever it is written.
        const KNOWN: Array<[string, RegExp]> = [
            ["compress.md:55", /end a line with `\(bN\)` where its text belongs/],
            ["schema description", /carries any block in the range whose \(bN\) ends a line/],
            ["arm e", /Carry each by ending a line with \(bN\) where its text belongs/],
        ]

        const flagged = corpus().flatMap(([surface, text]) =>
            ruleLines(text).map((line) => ({ surface, line: line.trim() })),
        )

        // A failure NAMES the offending surface and quotes the line, because the whole purpose
        // of this guard is to find a statement nobody anticipated.
        const unclassified = flagged
            .filter(({ line }) => !KNOWN.some(([, re]) => re.test(line)))
            .map(({ surface, line }) => `${surface}: ${line}`)
        assert.deepEqual(unclassified, [], "a line states the rule in an unrecognised form")

        // And each genuine statement is still present, so the guard cannot pass by the rule
        // having quietly disappeared from the corpus altogether.
        for (const [name, re] of KNOWN) {
            assert.ok(
                flagged.some(({ line }) => re.test(line)),
                `${name} still states the rule`,
            )
        }
    })

    it("FALSE-POSITIVE LOAD: the broadened detector stays quiet across the closed corpus", () => {
        // A fail-closed detector is only usable if it is also QUIET, so the load is measured
        // rather than assumed. Every flagged line across all 19 surfaces must be one of the
        // three genuine statements; anything else is noise this detector would cost us.
        //
        // Measured today: 5 flagged lines, 3 distinct statements, 0 noise. The five are the
        // three model-visible homes plus the two SOURCE DEFINITION lines of the latter two -
        // the same statements seen a second time through the source lens.
        const KNOWN =
            /end a line with `\(bN\)` where its text belongs|carries any block in the range whose \(bN\) ends a line|Carry each by ending a line with \(bN\) where its text belongs/

        const flagged = corpus().flatMap(([surface, text]) =>
            ruleLines(text).map((l) => `${surface}: ${l.trim()}`),
        )
        const noise = flagged.filter((entry) => !KNOWN.test(entry))

        assert.deepEqual(noise, [], "zero false positives across the closed corpus")
        assert.equal(flagged.length, 5, "and the flagged set is exactly the five known lines")
    })

    it("the REJECTED stricter rule reaches no shipped prompt or error text", () => {
        // `on its own line` is the rule C1 weighed and declined: it rescues no additional call
        // and breaks a genuine carry form agents use (`carried forward: (b4)`).
        for (const [name, text] of corpus()) {
            assert.ok(!text.includes("on its own line"), `${name} must not teach the stricter rule`)
        }
    })
})

// ===========================================================================
// C3 — the unframed path must not move (audit RA-S1)
//
// The frame relocation's whole licence is that the two BOUNDARY-RESOLUTION call sites of
// `throwCombinedIssues` keep throwing byte-identical strings. No existing golden covered them,
// so the property was asserted rather than tested. These are the lightest guard for it, and they
// belong with the change that made a shared helper configurable.
// ===========================================================================

describe("CP-ctx-063 C3 — the shared assembler's UNFRAMED branch is byte-unchanged", () => {
    const emptyContext = (): any => ({
        rawMessages: [],
        rawMessagesById: new Map(),
        rawIndexById: new Map(),
        summaryByBlockId: new Map(),
    })

    it("one boundary issue still throws the BARE string — no prefix, suffix, space or newline", () => {
        assert.throws(
            () => resolveBoundaryIds(emptyContext(), createTestSessionState(), "garbage", "msg0001"),
            (error: Error) => {
                assert.equal(
                    error.message,
                    "startId is invalid. Use an injected message ID (msgNNNN) or block ID (bN).",
                )
                return true
            },
        )
    })

    it("two boundary issues still throw the `- `-prefixed, newline-joined string", () => {
        assert.throws(
            () => resolveBoundaryIds(emptyContext(), createTestSessionState(), "garbage", "rubbish"),
            (error: Error) => {
                assert.equal(
                    error.message,
                    "- startId is invalid. Use an injected message ID (msgNNNN) or block ID (bN).\n" +
                        "- endId is invalid. Use an injected message ID (msgNNNN) or block ID (bN).",
                )
                return true
            },
        )
    })
})

// ===========================================================================
// The PRODUCER path — `compress.execute → parse → validate → inject → stage`
//
// The unit tests above drive `parseBlockPlaceholders` directly. These drive the entry point an
// agent actually invokes, so the fixture shape is the production shape and the argument
// threading, the eligibility gate and the effect guard are all in the path.
// ===========================================================================

function compressHarness(
    options: { outOfRangeBlock?: boolean; logger?: any; sessionId?: string } = {},
) {
    const state: any = createTestSessionState()
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 800
    state.contextAwareness.usableCapacity = 1_000
    state.modelContextLimit = 1_000
    state.modelInputLimit = 1_000
    state.manageableIdMapFrozen = true
    // A SECOND block anchored OUTSIDE the compressed range is what makes a multi-arm refusal
    // reachable through the real producer: carrying b2 twice from a b1..b1 range fires arm g
    // (out of range) AND arm h (carried twice) — the exact pairing the field incident produced,
    // and the shape whose embedded newlines B-1 is about.
    const blocks: any[] = [
        { blockId: 1, anchorMessageId: "a1", summary: "[Compressed conversation b1] STORED BODY" },
    ]
    if (options.outOfRangeBlock) {
        blocks.push({
            blockId: 2,
            anchorMessageId: "a2",
            summary: "[Compressed conversation b2] SECOND BODY",
        })
    }
    seedCurrentLegacyBlocks(state, blocks)

    const messages: any[] = [
        {
            info: {
                id: "u1",
                sessionID: "ses_cp063",
                role: "user",
                agent: "test-agent",
                model: { providerID: "test", modelID: "test-model" },
                time: { created: 100 },
                variant: "test",
            },
            parts: [{ type: "text", text: "manage this" }],
        },
        {
            info: {
                id: "a1",
                sessionID: "ses_cp063",
                role: "assistant",
                time: { created: 200 },
            },
            parts: [{ type: "text", text: "anchor message" }],
        },
    ]

    if (options.outOfRangeBlock) {
        messages.push({
            info: { id: "a2", sessionID: "ses_cp063", role: "assistant", time: { created: 300 } },
            parts: [{ type: "text", text: "second anchor, outside the compressed range" }],
        })
    }

    const logged: Array<{ message: string; fields: any }> = []
    const logger: any = {
        info(message: string, fields?: any) {
            logged.push({ message, fields })
        },
        debug() {},
        warn() {},
        error() {},
        forSession() {
            return logger
        },
    }

    const config: any = {
        manageNotification: "detailed",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            stepProtection: 0,
            promotion: { enabled: true },
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
    }

    const client: any = {
        session: { messages: async () => ({ data: messages }), prompt: async () => {} },
        tui: { showToast: async () => {} },
    }

    const run = async (
        summary: string,
        boundaries: { startId?: string; endId?: string } = {},
    ): Promise<unknown> => {
        const tool = createCompressTool({
            client,
            config,
            workingDirectory: "",
            // A REAL `Logger` can be injected, so an assertion can reach the production
            // serializer (`formatData` + `write`) — which is where B-1 actually lives. The
            // in-memory capture below cannot see a physical-line defect at all.
            logger: options.logger ?? logger,
            getState: () => state,
        } as any) as any
        return await tool.execute(
            {
                topic: "CP-063 producer",
                content: {
                    startId: boundaries.startId ?? "b1",
                    endId: boundaries.endId ?? "b1",
                    summary,
                },
            },
            { sessionID: (options.sessionId ?? null) as any, ask: async () => {}, messageID: "" },
        )
    }

    return { state, logged, run }
}

/**
 * The mid-sentence mention that USED to be accepted and silently spliced — the exact shape of
 * `call_FUKRX3o`. Hoisted so both the producer negative and the C4 refusal test can state their
 * premise against the same bytes rather than repeating an unguarded literal.
 */
const MID_LINE_MENTION = "Carrying (b1) forward into a genuinely new conclusion."

describe("CP-ctx-063 — the production path, end to end", () => {
    it("a line-final carry with genuine synthesis stages, and the stored text is spliced in", async () => {
        const f = compressHarness()
        const result = await f.run("(b1)\nAnd a genuinely new conclusion drawn across the range.")

        assert.equal(f.state.stagedOps.length, 1, String(result))
        const op: any = f.state.stagedOps[0]
        assert.deepEqual(op.consumedBlockIds, [1], "the block's identity is consumed")
        assert.match(op.expandedSummary, /STORED BODY/, "and its stored text is carried")
    })

    it("CP-ctx-095: an old padded alias refuses with guidance, logs once and leaves prior work staged", async () => {
        const f = compressHarness({ outOfRangeBlock: true })
        await f.run("(b2)\nA genuinely new conclusion about the second block.", { startId: "b2", endId: "b2" })
        const before = structuredClone(f.state.stagedOps)
        assert.equal(before.length, 1, "the unrelated operation really was staged")

        const refusal = "Compress failed: `content.summary` contains a malformed block carry marker: `(b01)`. To carry a block, use its exact ref in parentheses, for example `(b3)`. This call staged nothing and did not change your queue."
        await assert.rejects(() => f.run("(b01)\nA genuinely new conclusion about the first block."), { message: refusal })
        assert.deepEqual(f.state.stagedOps, before)
        const lines = f.logged.filter((line) => line.message === "compress refused - block placeholder")
        assert.equal(lines.length, 1)
        assert.equal(lines[0].fields.message, refusal)
    })

    it("the SAME block mentioned mid-sentence stages NOTHING and refuses legibly", async () => {
        // The behavioural change, at the surface the agent actually touches: this exact call is
        // the shape that used to be accepted with the block's whole body compiled into the
        // middle of the sentence.
        const f = compressHarness()
        // Premise first: this fixture really does carry a MID-LINE marker. Without it the test
        // would pass unchanged against a summary with no marker at all, and would no longer be
        // a statement about position.
        assertMidLineMarker(MID_LINE_MENTION, "(b1)")
        await assert.rejects(() => f.run(MID_LINE_MENTION), /neither carried nor replaced/)
        assert.equal(f.state.stagedOps.length, 0, "nothing staged")
    })

    it("C4: a placeholder refusal leaves exactly ONE operator-log line, with its diagnostic fields", async () => {
        // Today this class is invisible in the operator log — the only trace is an orphaned
        // INFO that is itself conditional on the range holding a protected output. Without this
        // line C1's effect cannot be confirmed in the field at all.
        const f = compressHarness()
        assertMidLineMarker(MID_LINE_MENTION, "(b1)")
        await assert.rejects(() => f.run(MID_LINE_MENTION), /neither carried nor replaced/)

        const lines = f.logged.filter((l) => l.message === "compress refused - block placeholder")
        assert.equal(lines.length, 1, "exactly one line, not one per arm")
        assert.equal(lines[0].fields.range, "b1\u2192b1")
        assert.deepEqual(lines[0].fields.required, [1], "the block the range required")
        assert.deepEqual(
            lines[0].fields.carried,
            [],
            "and NOTHING carried — which is the whole diagnostic: the agent believed it had",
        )
        assert.match(lines[0].fields.message, /neither carried nor replaced/)
    })

    it("C4 POSITIVE CONTROL: a successful compress in the same fixture emits no such line", async () => {
        // Without this, the assertion above would pass equally against a logger that emitted the
        // line unconditionally.
        const f = compressHarness()
        await f.run("(b1)\nAnd a genuinely new conclusion drawn across the range.")
        assert.equal(f.state.stagedOps.length, 1, "premise: this call really did succeed")
        assert.equal(
            f.logged.filter((l) => l.message === "compress refused - block placeholder").length,
            0,
        )
    })

    it("PRESERVED: a summary of nothing but a line-final marker still trips the re-wrap guard", async () => {
        // §5's AT-RISK row. C1 stops stripping PROSE `(bN)` from the authored remainder, so the
        // remainder is larger and the guard fires less often — direction-safe, but the identity
        // case it exists for must still be caught.
        const f = compressHarness()
        await assert.rejects(() => f.run("(b1)"), /would only re-wrap b1/)
        assert.equal(f.state.stagedOps.length, 0)
    })
})

// ===========================================================================
// C4 SERIALIZATION — one refusal must write ONE PHYSICAL LOG LINE (audit BLOCKER B-1)
//
// The tests above capture the logger's ARGUMENTS through an in-memory mock, which by
// construction cannot see this defect: the corruption happens downstream, when `Logger.formatData`
// interpolates a string value verbatim (`logger.ts:169-170`) into a record that `write` terminates
// with a single newline (`:206`). A C3 multi-arm refusal carries embedded newlines BY DESIGN, so
// the raw form turned one event into four physical lines — three of them orphaned continuations
// with no timestamp, level or component prefix.
//
// These drive the REAL `Logger` to a REAL file in a temp XDG home, so `formatData` and `write` are
// both in the path and the assertion is about the bytes an operator and the corpus reader see.
//
// The discriminator is the ORPHAN CHECK rather than a raw line count: every legitimate record
// begins with an ISO timestamp, so a continuation line is exactly a line that does not. That
// stays valid even if the compress path legitimately emits other records.
// ===========================================================================

const createdLogHomes: string[] = []
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME

/** Point the Logger at a fresh temp config home — resolved in its constructor, so call first. */
function freshLogHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "icm-cp063-log-"))
    createdLogHomes.push(dir)
    process.env.XDG_CONFIG_HOME = dir
    // The process resolves its log root once (CP-ctx-072 D2); re-resolve here, since an
    // earlier test's silent Logger may already have resolved it under another home.
    resetLogRootForTests()
    return dir
}

after(() => {
    if (ORIGINAL_XDG === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = ORIGINAL_XDG
    for (const dir of createdLogHomes) {
        try {
            rmSync(dir, { recursive: true, force: true })
        } catch {
            /* best-effort cleanup */
        }
    }
})

/**
 * The physical lines ICM wrote — the bytes an operator and the corpus reader actually see.
 *
 * Read from the unscoped daily file, because these fixtures run with `sessionID: null` exactly
 * as every other producer test here does. `getLogFilePath` only chooses WHICH file; `formatData`
 * and `write` — where B-1 lives — are identical on both paths. Holding the fixture byte-identical
 * to the passing producer tests isolates the single variable under test, the logger itself.
 */
function readDailyLogLines(home: string): string[] {
    const date = new Date().toISOString().split("T")[0]
    const p = join(home, "opencode", "logs", "icm", "daily", `${date}.log`)
    assert.ok(existsSync(p), `expected a daily log at ${p}`)
    return readFileSync(p, "utf8")
        .split("\n")
        .filter((l) => l.length > 0)
}

const ORPHAN = (lines: string[]): string[] =>
    lines.filter((l) => !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(l))

describe("CP-ctx-063 C4 — one refusal, one physical log line", () => {
    // Carrying an out-of-range block TWICE fires arm g and arm h together: the exact pairing the
    // field incident produced, and the shape whose embedded newlines B-1 is about.
    const MULTI_ARM = "(b1)\n(b2)\n(b2)"

    it("PREMISE: the fixture really does produce a multi-arm refusal carrying newlines", async () => {
        // Without this the serialization assertions below could pass against a one-arm refusal,
        // which is precisely how the original C4 test missed the defect.
        const f = compressHarness({ outOfRangeBlock: true })
        await assert.rejects(
            () => f.run(MULTI_ARM),
            (error: Error) => {
                assert.match(error.message, /outside the selected range/, "arm g fired")
                assert.match(error.message, /more than once/, "arm h fired")
                assert.ok(error.message.includes("\n"), "and the message genuinely carries newlines")
                return true
            },
        )
    })

    it("the REAL logger writes that refusal as exactly ONE physical line", async () => {
        __resetSessionLogState()
        const home = freshLogHome()
        const f = compressHarness({ outOfRangeBlock: true, logger: new Logger(true) })

        // Matched, not bare: a bare `rejects` accepts ANY rejection, including one thrown
        // before C4 ever runs — which would make every assertion below vacuous.
        await assert.rejects(() => f.run(MULTI_ARM), /outside the selected range/)
        await flushLogs()

        const lines = readDailyLogLines(home)
        const refusals = lines.filter((l) => l.includes("compress refused - block placeholder"))

        assert.equal(refusals.length, 1, "exactly one refusal event")
        assert.deepEqual(
            ORPHAN(lines),
            [],
            `no orphaned continuation lines — every record must carry its own timestamp prefix.\nGot:\n${lines.join("\n")}`,
        )

        // Escaped, NOT truncated: both clauses survive in the single record.
        assert.match(refusals[0], /outside the selected range/)
        assert.match(refusals[0], /more than once/)
        assert.match(refusals[0], /\\n/, "the newlines are escaped into the record, not emitted")
    })

    it("an accepted whitespace-padded range ref is NORMALIZED, not logged raw", async () => {
        __resetSessionLogState()
        const home = freshLogHome()
        const f = compressHarness({ logger: new Logger(true) })

        // `parseBoundaryId` trims before resolving, so this is an argument ICM legitimately
        // ACCEPTS — the refusal comes from the undisposed block, not from the ref. Logged raw,
        // its newlines were a second line-injection route available to a model-authored value.
        await assert.rejects(
            () => f.run("no marker at all", { startId: "\nb1\n" }),
            /neither carried nor replaced/,
        )
        await flushLogs()

        const lines = readDailyLogLines(home)
        assert.deepEqual(
            ORPHAN(lines),
            [],
            `no orphaned continuation lines.\nGot:\n${lines.join("\n")}`,
        )
        const refusal = lines.find((l) => l.includes("compress refused - block placeholder"))
        assert.ok(refusal, "the refusal was logged")
        assert.match(refusal, /range=b1\u2192b1/, "canonical refs, not the raw padded argument")
    })
})
