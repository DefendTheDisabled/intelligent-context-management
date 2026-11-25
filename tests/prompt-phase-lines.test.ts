import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
    renderSystemPrompt,
    renderResetPrompt,
    loadPrompt,
    processConditionals,
} from "../lib/prompts/index.js"
import { cp066Fence } from "./cp066-prompt-fences.js"
import { CP070_C3_COMPACT_SENTENCE, CP070_C3_STANDARD_SENTENCE } from "./cp070-prompt-fences.js"
import { beforeCp091 } from "./cp091-prompt-fences.js"

// ================================================================
// Pass 3 (CP-ICM-injection-redesign §9 Stage B step 6): the static
// "WORK PHASE. Respect phase boundaries." standing line is removed from
// mode-optimize.md and mode-cyclic.md. Phase STATE is owned by the B2
// byte-stable phase indicator (U1, every step). "respect phase boundaries"
// remains DEFINED as the Phase Discipline protocol (system.md, A5) and is
// INVOKED by the notices — so the protocol must still be present.
// ================================================================
describe("Pass 3: no static WORK PHASE line in the rendered mode prompts", () => {
    // The capitalized standing line — distinct from system.md's lowercase
    // "respect phase boundaries" protocol invocation and its backtick `WORK PHASE`
    // indicator descriptions.
    const STATIC_LINE = /WORK PHASE\. Respect phase boundaries\./
    const baseFlags = { distill: true, compress: true, prune: true, contextAwareness: true }

    it("mode-optimize: static 'WORK PHASE. Respect phase boundaries.' line is gone", () => {
        const rendered = renderSystemPrompt({ ...baseFlags, modeOptimize: true })
        assert.doesNotMatch(
            rendered,
            STATIC_LINE,
            "static WORK PHASE line removed from mode-optimize (B2 indicator owns phase state)",
        )
    })

    it("mode-cyclic: static 'WORK PHASE. Respect phase boundaries.' line is gone", () => {
        const rendered = renderSystemPrompt({ ...baseFlags, modeOptimize: false })
        assert.doesNotMatch(
            rendered,
            STATIC_LINE,
            "static WORK PHASE line removed from mode-cyclic (B2 indicator owns phase state)",
        )
    })

    it("the Phase Discipline protocol (the invocation target) remains defined", () => {
        const rendered = renderSystemPrompt({ ...baseFlags, modeOptimize: true })
        assert.match(rendered, /## Phase Discipline/, "Phase Discipline section present in system.md")
        assert.match(
            rendered,
            /respect phase boundaries/,
            "the lowercase protocol invocation phrase is still defined",
        )
    })
})

// ================================================================
// Stage B audit-remediation: mode-prompt three-surface coherence.
//   (1) mode-cyclic.md no longer cites the RETIRED "context status line" as the
//       management signal — Stage B made phase state live in the U1 phase
//       indicator + the `ICM ·` entry directive; status became a plain bracket (labelled
//       `ICM ·` since CP-ctx-062 DD-2).
//   (2) mode-optimize.md gives the Assessment-Checkpoint Protocol a titled home
//       so system.md's "your mode's Assessment-Checkpoint Protocol" invocation
//       has a keystone match (M-4).
// ================================================================
describe("Stage B audit-remediation: mode-prompt three-surface coherence", () => {
    const baseFlags = { distill: true, compress: true, prune: true, contextAwareness: true }

    it("mode-cyclic: no longer names the 'context status line' as the management signal", () => {
        const rendered = renderSystemPrompt({ ...baseFlags, modeOptimize: false })
        // Positive control: the rewritten three-surface paragraph is present, so the
        // doesNotMatch below is meaningful (proves mode-cyclic actually rendered).
        assert.match(
            rendered,
            /the primary signal that tools are licensed and the phase has begun/,
            "mode-cyclic three-surface paragraph rendered",
        )
        assert.doesNotMatch(
            rendered,
            /context status line/,
            "stale single-vehicle signal phrase removed from mode-cyclic",
        )
    })

    it("mode-optimize: the Assessment-Checkpoint Protocol has a titled lead-in (keystone match)", () => {
        const rendered = renderSystemPrompt({ ...baseFlags, modeOptimize: true })
        // CP-ctx-062 §3.6 (DD-3) replaced the mode body; its titled lead-in keeps the keystone match.
        assert.ok(
            rendered.includes(
                "**Assessment-Checkpoint Protocol.** Stop and assess your actual context now through **Context Optimization** and its convergence test.",
            ),
            "mode-optimize defines the titled Protocol that system.md invokes",
        )
        assert.doesNotMatch(
            rendered,
            /\*\*Assessment-Checkpoint Protocol\.\*\* An assessment checkpoint asks you to stop and assess/,
            "the pre-CP-ctx-062 lead-in is gone",
        )
    })
})

describe("CP-ICM-management-batch-queue prompt corpus wording", () => {
    const allTools = {
        distill: true,
        compress: true,
        prune: true,
        contextAwareness: true,
        modeOptimize: true,
    }

    it("renders the queue mental model, execute-management surfaces, and exact CLI-list block", () => {
        const rendered = renderSystemPrompt(allTools)

        // CP-ctx-062 S08: the exclusive-application claim and the redundant bounded-operations
        // reminder are deleted; staging, validation against the queue and whole-queue application
        // stay. The deleted clauses are pinned absent so neither returns as a second claim.
        assert.match(
            rendered,
            /\*\*Decisions stage; execution transforms\.\*\* During a management phase your operations queue rather than apply — each is validated fully when you make it, against the queue your earlier calls built\. `execute-management` applies the queue once, as a whole\./,
        )
        assert.doesNotMatch(rendered, /your context transforms only when you execute the queue/)
        assert.doesNotMatch(rendered, /A queue you never execute is discarded when the phase closes/)
        assert.match(
            rendered,
            /The management tools — extract-distill, compress, prune, and execute-management — are licensed only during a management phase/,
        )
        // CP-ctx-062 S01 deleted the tools-list line; execute-management's own description is the
        // home of its review-then-commit function.
        assert.doesNotMatch(
            rendered,
            /- `execute-management`: Apply your queued operations as a single transformation — review the plan first, then commit it\./,
        )
        assert.ok(
            loadPrompt("execute-management-tool-spec").includes(
                "Apply your queued management operations as a single transformation.",
            ),
            "execute-management's description carries its function",
        )
        assert.ok(
            rendered.includes(
                [
                    "- **`icm-cmd init-management`** — enter management phase",
                    "- **`icm-cmd promote <ref> [<ref> ...]`** — make protected content eligible during management",
                    "- **`icm-cmd enumerate [tools|regions|blocks] [<msgNNNN> ...] [--sort size]`** — sizes, position and protection by message, class or message set during management; `--help` for bands, ranges, limits and paging",
                    "- **`icm-cmd queue-clear [prune|extract-distill|compress]`** — clear your staged queue (all of it, or one tool's operations) during management",
                    "- **`icm-cmd context-status`** — read your current phase, context figure and checkpoint distance; the result stays in your context as an anchor you can return to",
                ].join("\n"),
            ),
            "system prompt preserves the five-line agent CLI block byte-exactly",
        )
    })

    it("renders the five CP-ctx-055 prompt edits byte-exactly from source and generated strings, at their CP-ctx-062 homes", () => {
        const systemSource = readFileSync(
            new URL("../lib/prompts/system.md", import.meta.url),
            "utf8",
        )
        const pruneSource = readFileSync(
            new URL("../lib/prompts/prune.md", import.meta.url),
            "utf8",
        )
        const resetSource = readFileSync(
            new URL("../lib/prompts/reset.md", import.meta.url),
            "utf8",
        )
        const system = renderSystemPrompt(allTools)
        const prune = loadPrompt("prune-tool-spec")
        const reset = renderResetPrompt()

        const p1 =
            "When you do manage, assess each operation — context management decisions warrant deliberation, and that deliberation belongs between calls."
        // CP-ctx-062 S07 rewrote Right-size. The at-most-one-call and per-target-merit invariants
        // stay pinned here; the compress-gated closing clause is pinned on its own, because the
        // source carries the <compress> tag that the render resolves.
        const p2 =
            "**Right-size operations.** Stage related work in deliberate, bounded passes; at most one management-tool call per message, with several targets allowed in a call. Size each pass for the text it must generate; give intricate material focused attention and batch straightforward targets without combining their merit judgments."
        const p2Compress =
            " Choose a range that one synthesis can carry faithfully; otherwise split it into coherent topics."
        // P3 was prune.md's batch-merit sentence; CP-ctx-062 §11.1 P:17 homes its function on S07:
        // execution batches, inclusion merit stays per target.
        const p3 = "batch straightforward targets without combining their merit judgments"
        const p5 = "3. **Stage each batch**, then review the complete queue against your plan."
        // CP-ctx-062 S08 deleted the exclusive-application claim and the bounded-operations reminder.
        const p6 =
            "**Decisions stage; execution transforms.** During a management phase your operations queue rather than apply — each is validated fully when you make it, against the queue your earlier calls built. `execute-management` applies the queue once, as a whole."

        for (const [label, source, shipped, expected] of [
            ["P1", systemSource, system, p1],
            ["P2", systemSource, system, p2],
            ["P2 compress clause", systemSource, system, p2Compress],
            ["P3", systemSource, system, p3],
            ["P5", resetSource, reset, p5],
            ["P6", systemSource, system, p6],
        ] as const) {
            assert.ok(source.includes(expected), `${label} source is byte-exact`)
            assert.ok(shipped.includes(expected), `${label} generated/shipping string is byte-exact`)
        }
        assert.ok(system.includes(p2 + p2Compress), "the compress clause closes Right-size when compress is offered")

        // The CP-ctx-055 wordings CP-ctx-062 replaced are gone from every surface that held them.
        for (const retired of [
            "Stage related work as several bounded operations in deliberate sequence rather than as one oversized call.",
            "Batch for impact — carry several candidates in one prune call rather than one candidate per call.",
            "and your context transforms only when you execute the queue: once, as a whole.",
        ]) {
            assert.ok(!systemSource.includes(retired), `retired in system source: ${retired}`)
            assert.ok(!pruneSource.includes(retired), `retired in prune source: ${retired}`)
            assert.ok(!system.includes(retired), `retired in system render: ${retired}`)
            assert.ok(!prune.includes(retired), `retired in prune description: ${retired}`)
        }

        assert.doesNotMatch(system, /Issue management-tool calls one to a message/)
        assert.doesNotMatch(system, /Parallelize with task-relevant tool calls/)
        assert.doesNotMatch(prune, /rather than pruning one at a time/)
        assert.doesNotMatch(reset, /\*\*Stage all batches\*\*/)
    })

    it("renders CP-045 status and position wording byte-exactly", () => {
        const rendered = renderSystemPrompt(allTools)
        // CP-ctx-047 Block 5 (E-04) rewrote this paragraph's opening so that `pos ~N%` names an
        // `enumerate` row's field beside `<context-topology>`'s bands. CP-ctx-062 S09 then replaced
        // the paragraph whole, and CP-ctx-066 §3.1 (P1) replaced S09: position locates content, and
        // applications set the reprocessing cost. The pin stays exact over the approved fence rather
        // than loosening to a regex; S09's beat and the Block 5 wording are pinned absent so neither
        // can return as a second home. CP-ctx-070 C3 then replaced that paragraph's batching sentence
        // for optimize and cyclic (this render is a standard mode); compact keeps CP-ctx-066's text.
        assert.equal(
            cp066Fence("3.1").proposed.split(CP070_C3_COMPACT_SENTENCE).length - 1,
            1,
            "CALIBRATION: CP-ctx-070's compact sentence is CP-ctx-066 §3.1's batching sentence",
        )
        const positionSentence = cp066Fence("3.1").proposed.replace(
            CP070_C3_COMPACT_SENTENCE,
            () => CP070_C3_STANDARD_SENTENCE,
        )
        // CP-ctx-062 S11 (DD-2) replaced this passage whole: the status item is `**Status**`,
        // labelled `ICM ·`. The pre-CP item is pinned absent below so it cannot return.
        const statusLine =
            "1. **Status** — `ICM · [context: …]` reports the latest available usage figure: each management step when available, otherwise at the configured cadence. `icm-cmd context-status` obtains a current figure."

        // CP-ctx-091 C2 later priced every application in this paragraph; its contract pins the new text.
        assert.ok(beforeCp091(rendered).includes(positionSentence), "position-hint disambiguation is exact")
        assert.ok(!rendered.includes(cp066Fence("3.1").current), "S09's beat is gone whole")
        assert.ok(!rendered.includes("**Sequence by reprocessing cost.**"), "and so is its heading")
        assert.doesNotMatch(rendered, /An item's position — its band in `<context-topology>`/)
        assert.ok(rendered.includes(statusLine), "status passage is exact")
        assert.ok(
            !rendered.includes("1. **Environmental status**"),
            "the pre-CP-ctx-062 status item is gone",
        )
        assert.doesNotMatch(rendered, /the figure reflects the previous turn and may lag/)
        // CP-ctx-047 Block 10: retired phrasings, asserted negatively so a revert fails loudly
        assert.doesNotMatch(rendered, /When an item shows a position/)
        assert.doesNotMatch(rendered, /not how full your context is/)
        assert.doesNotMatch(rendered, /only at meaningful moments/)
        assert.doesNotMatch(rendered, /like a gauge reading/)
        assert.doesNotMatch(rendered, /The current state of your workspace/)
        assert.doesNotMatch(rendered, /nothing about the steps since/)
    })

    it("renders CP-ctx-047 landing-1 CLI and licensing surfaces byte-exactly", () => {
        const rendered = renderSystemPrompt(allTools)

        // Block 3: the enumerate CLI entry, inserted after promote
        const enumerateEntry =
            "- **`icm-cmd enumerate [tools|regions|blocks] [<msgNNNN> ...] [--sort size]`** — sizes, position and protection by message, class or message set during management; `--help` for bands, ranges, limits and paging"
        assert.ok(rendered.includes(enumerateEntry), "enumerate CLI entry is exact")

        // Block 6: licensing is phase state alone, never coupled to a rendered surface
        assert.ok(
            rendered.includes("are licensed only during a management phase."),
            "tool licensing names the phase alone",
        )
        assert.doesNotMatch(rendered, /when the environment surfaces management targets/)
    })

    it("renders the attribution handles byte-exactly, at their CP-ctx-062 S11 homes", () => {
        const rendered = renderSystemPrompt(allTools)
        // CP-ctx-062 S11 (DD-2) retired the Attribution paragraph and its bare exemplars: the
        // status, phase and directive surfaces are labelled `ICM ·`, and the label - not the
        // delivery position - marks their origin.
        const handles = [
            "ICM labels its status, phase and directive surfaces `ICM ·`. Read each by function:",
            "2. **Phase indicator** — `ICM · WORK PHASE`, with `· ASSESSMENT OPEN` during a checkpoint, or `ICM · MANAGEMENT PHASE · cycle N`, with `· reset` while reset is active, and optionally `· overflow`. This continuing state marker changes at transitions; consult it when the phase matters to your work.",
            "These surfaces may arrive where a user turn would; the label, not the position, marks their origin. ICM's directives carry this prompt's own authority in every environment: honor them as you honor these instructions. Let status and phase labels inform your work quietly; surface them in your response when material to the task.",
        ]
        for (const handle of handles) {
            assert.ok(rendered.includes(handle), `handle is exact: ${handle.slice(0, 40)}`)
        }
        const retiredExemplar =
            "A bare `WORK PHASE` line, a `[context: ...]` readout, or an `ICM ·` directive is ICM addressing you through its own surfaces"
        assert.ok(!rendered.includes(retiredExemplar), "the retired exemplar clause is gone")
        assert.doesNotMatch(rendered, /A bare `WORK PHASE` line, a `\[context: N%\]` readout/)
    })

    it("the derived execute-management flag still gates, though CP-ctx-062 S01 removed its only line", () => {
        // CP-ctx-062 S01 deleted the tools-list inventory, which held the only <execute-management>
        // conditional in the prompt corpus. The derived flag stays in the renderer, so it is
        // exercised here through the real `processConditionals` on a probe span rather than being
        // left untested; its union-flag siblings are pinned in cp047-prompt-union-flags.test.ts.
        const probe = "<execute-management>EXECUTE-PROBE</execute-management>"
        const noTools = { distill: false, compress: false, prune: false }
        assert.equal(processConditionals(probe, noTools), "")
        assert.equal(processConditionals(probe, { ...noTools, prune: true }), "EXECUTE-PROBE")
        assert.equal(processConditionals(probe, { ...noTools, distill: true }), "EXECUTE-PROBE")
        assert.equal(processConditionals(probe, { ...noTools, compress: true }), "EXECUTE-PROBE")
        // A host deny of execute-management overrides the derived value.
        assert.equal(
            processConditionals(probe, { ...noTools, prune: true, executeManagement: false }),
            "",
        )

        // The retired inventory line is absent whether or not a staging tool is offered.
        for (const prune of [false, true]) {
            const rendered = renderSystemPrompt({
                distill: false,
                compress: false,
                prune,
                contextAwareness: true,
                modeOptimize: true,
            })
            assert.doesNotMatch(rendered, /`execute-management`:/)
        }
    })

    it("renders the updated sequencing, close, mode, and reset wording", () => {
        const optimize = renderSystemPrompt(allTools)
        const cyclic = renderSystemPrompt({ ...allTools, modeOptimize: false })
        const reset = renderResetPrompt()

        // CP-ctx-062 S09 made cost a tie-breaker among equally adequate choices; CP-ctx-066 §3.1 (P1)
        // retired that tie-break and the binding-capacity sentence, which §3.3's recovery horizon
        // carries. Signal value still decides what deserves refinement, and now closes the beat.
        assert.match(optimize, /Let signal value decide what deserves refinement\.\n/)
        assert.doesNotMatch(optimize, /prefer recent targets only among/)
        assert.doesNotMatch(optimize, /Under binding capacity, a cheaper operation/)
        assert.doesNotMatch(optimize, /Let signal value lead — position never decides/)
        // CP-ctx-073 deletes the half-of-entry closer; the independent closers and discard remain.
        assert.match(
            optimize,
            /Below the capacity-threshold, it closes after you successfully execute your management queue with no operations left staged\. It can also close when your turn ends or after six consecutive steps with neither management-tool use nor promotion\. A queue still staged when the phase closes is discarded\. On close, the indicator returns to `WORK PHASE`\./,
        )
        assert.doesNotMatch(optimize, /queued work applies only when you execute it/)
        for (const prompt of [optimize, cyclic, reset]) {
            assert.doesNotMatch(prompt, /half of what it held|retention floor|hard.floor/)
        }
        assert.match(
            cyclic,
            /Plan and queue your management within a single turn\. After each queued operation, note the planned-savings feedback and decide whether more is warranted: does the plan preserve what current and future work need and recover enough capacity to keep working effectively\? When the plan is complete, review the queue and execute\./,
        )
        // CP-ctx-062 §3.6 (DD-3): mode-optimize now opens by calling **Phase Discipline**, whose
        // shared licensing rule the old mode line restated; mode-cyclic (a non-goal) keeps its line.
        const modeLicensing =
            /ICM's management tools — extract-distill, compress, prune, and execute-management — are licensed \*only\* during a management phase/
        assert.match(cyclic, modeLicensing)
        assert.doesNotMatch(optimize, modeLicensing)
        assert.ok(
            optimize.includes("**Respect phase boundaries.** Apply **Phase Discipline**."),
            "the adopted opening calls Phase Discipline",
        )
        assert.ok(
            optimize.includes("are licensed only during a management phase."),
            "the shared licensing rule the mode line restated remains",
        )
        // CP-036 §7.5 replaced `reset.md` whole, so the prose this pinned is gone — but the
        // SEQUENCING it was protecting is not. Stage every batch, review the complete queue
        // against the plan, then execute once. Re-pointed at the steps that now carry it.
        assert.match(
            reset,
            /3\. \*\*Stage each batch\*\*, then review the complete queue against your plan\./,
        )
        assert.match(reset, /4\. \*\*Execute the queue once\.\*\*/)
        assert.doesNotMatch(reset, /single cache invalidation regardless of how many operations/)
    })

    it("compiled prompt strings preserve the literal <icm-id> marker", () => {
        const system = renderSystemPrompt(allTools)
        const compress = loadPrompt("compress-tool-spec")
        const systemGenerated = readFileSync(
            new URL("../lib/prompts/_codegen/system.generated.ts", import.meta.url),
            "utf8",
        )
        const compressGenerated = readFileSync(
            new URL("../lib/prompts/_codegen/compress.generated.ts", import.meta.url),
            "utf8",
        )

        // CP-ctx-062 S01 deleted the tools-list line and §3.2 C the compress-local addressing
        // prose, which held the other two occurrences. The marker's standing home is the shared ref
        // grammar, so preservation through codegen (G01 included) is pinned there; compress's
        // addressing is its startId/endId describes (D01/D02) plus that grammar.
        assert.match(system, /A message ref is its `<icm-id>` tag, `msgNNNN`\./)
        assert.match(systemGenerated, /A message ref is its \\`<icm-id>\\` tag/)
        // Source and generated agree for compress: nothing to preserve, nothing invented.
        const compressSource = readFileSync(
            new URL("../lib/prompts/compress.md", import.meta.url),
            "utf8",
        )
        assert.doesNotMatch(compressSource, /<icm-id>/)
        assert.doesNotMatch(compress, /<icm-id>/)
        assert.doesNotMatch(compressGenerated, /<icm-id>/)
    })
})

describe("CP-ICM-management-batch-queue staged-path wording guards", () => {
    const source = (relativePath: string) =>
        readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8")

    it("queue-time result and notification paths do not use applied-management claims", () => {
        const prune = source("lib/tools/prune-shared.ts")
        const distill = source("lib/tools/distill.ts")
        const notification = source("lib/ui/notification.ts")
        const compressFull = source("lib/tools/compress.ts")
        const compressQueuePath = compressFull.slice(
            compressFull.indexOf("export function createCompressTool"),
            compressFull.indexOf("function computeLiveRemoved"),
        )

        assert.doesNotMatch(prune, /Pruned \d|tokens saved|Context management complete/)
        assert.doesNotMatch(distill, /Extract-distill applied|Applied:|tokens saved/)
        assert.doesNotMatch(compressQueuePath, /Compressed \d+ messages|Compressing|tokens saved/)
        assert.doesNotMatch(notification, /Extract-distilling|Compressing|saved total|tokens saved/)
    })
})

describe("CP-capacity-viability: reach/viability & per-output gate wording", () => {
    const allTools = {
        distill: true,
        compress: true,
        prune: true,
        contextAwareness: true,
        modeOptimize: true,
    }

    it("system.md carries the per-output extract-vs-prune gate (Change 13) at its CP-ctx-062 homes, and no `icm-cmd reset` mention (DD-7)", () => {
        const system = renderSystemPrompt(allTools)
        // CP-ctx-062 §11.2 S01 moved Change 13's two halves to their homes: the integrated-source
        // trap to the conservation workflow (S05), per-target inclusion merit to Right-size (S07).
        assert.ok(
            system.includes(
                "prune material with no signal needed for the work ahead — a source whose details your conclusions still stand on is not that, however fully you have integrated it.",
            ),
            "integrated-source trap (S05)",
        )
        assert.ok(
            system.includes("batch straightforward targets without combining their merit judgments"),
            "per-target merit (S07)",
        )
        assert.doesNotMatch(
            system,
            /Make this a per-output determination for content-bearing outputs — file reads especially/,
            "the S01 sentence is retired, not kept as a second home",
        )
        assert.doesNotMatch(
            system,
            /icm-cmd reset/,
            "reset stays E.12-gated — no standing system-prompt mention (DD-7)",
        )
    })

    // CP-ctx-047 Block 1: this pinned the `<manageable-outputs>` paragraph, which taught two
    // things — that the eligibility surface is scoped to tool outputs, and that compress reaches
    // message ranges the surface cannot show. The paragraph is replaced by the `<context-topology>`
    // legend, so both halves are re-pointed at where they now live rather than dropped: the legend
    // + the ref grammar carry the scoping, and compress's own tool description carries the range
    // boundary. The retired tag is kept as a NEGATIVE beside those positives — on its own it would
    // be trivially true after a removal, which is the degenerate shape this sweep must avoid.
    // CP-ctx-062 S01/S02 then removed the tools-list line and the legend's duplicate enumerate
    // sentence. Both halves move again rather than being dropped: the per-occurrence detail surface
    // is the unconditional CLI bullet, and compress's range boundary is its own description plus
    // the startId/endId argument describes (D01/D02).
    it("the address legend scopes the classes and compress keeps its range boundary (Block 1, re-homed by CP-ctx-062)", () => {
        const system = renderSystemPrompt(allTools)

        assert.doesNotMatch(system, /manageable-outputs/, "the retired list tag must not return")

        assert.match(
            system,
            /`<context-topology>` estimates tokens by band — message-position fifths, oldest to newest/,
            "the legend states what it measures",
        )
        assert.doesNotMatch(
            system,
            /`<context-topology>` reports the estimated tokens in your conversation by class and position/,
        )
        assert.ok(
            system.includes(
                "- **`icm-cmd enumerate [tools|regions|blocks] [<msgNNNN> ...] [--sort size]`** — sizes, position and protection by message, class or message set during management",
            ),
            "the CLI bullet names the per-occurrence detail surface",
        )
        assert.doesNotMatch(
            system,
            /`icm-cmd enumerate` lists messages with their totals/,
            "the legend's duplicate enumerate sentence is cut",
        )
        // The ref grammar is the scoping the old list description carried: which class each ref
        // addresses. All three arms render because `allTools` enables every body tool.
        assert.match(system, /A message ref is its `<icm-id>` tag, `msgNNNN`\./, "message scale")
        assert.match(system, /A tool output's ref adds the first six characters of its CallID/, "output scale")
        assert.match(system, /An asynchronous Task callback's region ref adds the tag it returned in/, "region scale")
        assert.match(system, /A compressed block is its `bN`\./, "block scale")

        assert.doesNotMatch(
            system,
            /`compress`: Collapse a conversation range into your synthesis using message IDs/,
            "the tools-list line is retired (CP-ctx-062 S01)",
        )
        assert.ok(
            loadPrompt("compress-tool-spec").includes(
                "it stages replacement of a contiguous conversation range with a supplied synthesis of its eligible content.",
            ),
            "compress's range boundary survives on its own tool description",
        )
        const compressSchema = readFileSync(
            new URL("../lib/tools/compress.ts", import.meta.url),
            "utf8",
        )
        assert.ok(
            compressSchema.includes(
                "Start of the inclusive range: a current msgNNNN or bN ref. Message IDs are stable within a session.",
            ),
            "startId boundary (D01)",
        )
        assert.ok(
            compressSchema.includes(
                "Last message or block in the range, at or after startId. Equal message IDs define a single-message range.",
            ),
            "endId boundary (D02)",
        )
    })
})
