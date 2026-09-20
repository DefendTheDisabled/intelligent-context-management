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
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import { createCompressTool } from "../lib/tools/compress.js"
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
        // `ses_f6dcdbfc3ffejLFt6PuyjGc3b2`, 2026-09-19T23:27:50Z, range msg1071→msg1103. Both
        // blocks were outside the range, so it was rejected with
        // `Invalid block placeholders for selected range: (b34), (b35)` — three days after
        // CP-ctx-060 §16 recorded this class as removed.
        const summary = "the session carried `(b34)`/`(b35)` placeholders into the summary"
        assert.notEqual(tailAfter(summary, "(b34)").trim(), "", "FIXTURE GUARD: a backtick follows")
        assert.deepEqual(ids(summary), [])
    })

    it("`call_FUKRX3o`'s prose reference yields ZERO, then rejects by the unhandled-block arm", () => {
        // The SILENT-CORRUPTION case, and the one completed call C1 deliberately breaks: it was
        // ACCEPTED and staged with block 4's whole stored text compiled into the middle of that
        // sentence. It now fails loudly instead.
        const summary =
            "The earlier evidence are retained in (b4). All work remained uncommitted at a69608d."
        assert.deepEqual(ids(summary), [], "a reference, not an instruction")
        assert.throws(
            () => validateSummaryPlaceholders(parseBlockPlaceholders(summary), [4], blockMap(4), []),
            /Block not handled/,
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
            /Block not handled/,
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
            /Invalid block placeholders for selected range/,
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
            /Duplicate block placeholders are not allowed/,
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

function compressHarness() {
    const state: any = createTestSessionState()
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 800
    state.contextAwareness.usableCapacity = 1_000
    state.modelContextLimit = 1_000
    state.modelInputLimit = 1_000
    state.managementEntryTokenCount = 800
    state.manageableIdMapFrozen = true
    seedCurrentLegacyBlocks(state, [
        { blockId: 1, anchorMessageId: "a1", summary: "[Compressed conversation b1] STORED BODY" },
    ])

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
            hardFloor: { enabled: true, retentionPct: 0.5 },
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

    const run = async (summary: string): Promise<unknown> => {
        const tool = createCompressTool({
            client,
            config,
            workingDirectory: "",
            logger,
            getState: () => state,
        } as any) as any
        return await tool.execute(
            { topic: "CP-063 producer", content: { startId: "b1", endId: "b1", summary } },
            { sessionID: null as any, ask: async () => {}, messageID: "" },
        )
    }

    return { state, logged, run }
}

describe("CP-ctx-063 — the production path, end to end", () => {
    it("a line-final carry with genuine synthesis stages, and the stored text is spliced in", async () => {
        const f = compressHarness()
        const result = await f.run("(b1)\nAnd a genuinely new conclusion drawn across the range.")

        assert.equal(f.state.stagedOps.length, 1, String(result))
        const op: any = f.state.stagedOps[0]
        assert.deepEqual(op.consumedBlockIds, [1], "the block's identity is consumed")
        assert.match(op.expandedSummary, /STORED BODY/, "and its stored text is carried")
    })

    it("the SAME block mentioned mid-sentence stages NOTHING and refuses legibly", async () => {
        // The behavioural change, at the surface the agent actually touches: this exact call is
        // the shape that used to be accepted with the block's whole body compiled into the
        // middle of the sentence.
        const f = compressHarness()
        await assert.rejects(
            () => f.run("Carrying (b1) forward into a genuinely new conclusion."),
            /Block not handled/,
        )
        assert.equal(f.state.stagedOps.length, 0, "nothing staged")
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
