import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { renderSystemPrompt, renderResetPrompt, loadPrompt } from "../lib/prompts/index.js"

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
//       indicator + the `ICM ·` entry directive; status is now a plain bracket.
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
        assert.match(
            rendered,
            /\*\*Assessment-Checkpoint Protocol\.\*\* An assessment checkpoint asks you to stop and assess/,
            "mode-optimize defines the titled Protocol that system.md invokes",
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

        assert.match(
            rendered,
            /\*\*Decisions stage; execution transforms\.\*\* During a management phase your operations queue rather than apply — each is validated fully when you make it, against the queue your earlier calls built, and your context transforms only when you execute the queue: once, as a whole\. Plan in bounded operations as ever\. A queue you never execute is discarded when the phase closes\./,
        )
        assert.match(
            rendered,
            /The management tools — extract-distill, compress, prune, and execute-management — are licensed only during a management phase/,
        )
        assert.match(
            rendered,
            /- `execute-management`: Apply your queued operations as a single transformation — review the plan first, then commit it\./,
        )
        assert.ok(
            rendered.includes(
                [
                    "- **`icm-cmd init-management`** — enter management phase",
                    "- **`icm-cmd promote <ref> [<ref> ...]`** — make protected outputs eligible during management",
                    "- **`icm-cmd enumerate [tools|regions|blocks] [<msgNNNN> ...] [--sort size]`** — sizes, position and protection by message, class or message set during management; `--help` for bands, ranges, limits and paging",
                    "- **`icm-cmd queue-clear [prune|extract-distill|compress]`** — clear your staged queue (all of it, or one tool's operations) during management",
                    "- **`icm-cmd context-status`** — read your current context figure and checkpoint distance; the result stays in your context as an anchor you can return to",
                ].join("\n"),
            ),
            "system prompt preserves the five-line agent CLI block byte-exactly",
        )
    })

    it("renders the five CP-ctx-055 prompt edits byte-exactly from source and generated strings", () => {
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
        const p2 =
            "**Right-size operations.** Stage related work as several bounded operations in deliberate sequence rather than as one oversized call. Issue at most one management-tool call per message — several targets in one call. Each extract-distill target and each compression summary is text you generate in a single response, so a large call is a heavy generation — split it into clean, complete passes, each worth doing."
        const p3 =
            "Batch for impact — carry several candidates in one prune call rather than one candidate per call. A content-bearing tool output joins a prune batch only when assessment finds it is not worth extract-distilling."
        const p5 = "3. **Stage each batch**, then review the complete queue against your plan."
        const p6 =
            "**Decisions stage; execution transforms.** During a management phase your operations queue rather than apply — each is validated fully when you make it, against the queue your earlier calls built, and your context transforms only when you execute the queue: once, as a whole. Plan in bounded operations as ever. A queue you never execute is discarded when the phase closes."

        for (const [label, source, shipped, expected] of [
            ["P1", systemSource, system, p1],
            ["P2", systemSource, system, p2],
            ["P3", pruneSource, prune, p3],
            ["P5", resetSource, reset, p5],
            ["P6", systemSource, system, p6],
        ] as const) {
            assert.ok(source.includes(expected), `${label} source is byte-exact`)
            assert.ok(shipped.includes(expected), `${label} generated/shipping string is byte-exact`)
        }

        assert.doesNotMatch(system, /Issue management-tool calls one to a message/)
        assert.doesNotMatch(system, /Parallelize with task-relevant tool calls/)
        assert.doesNotMatch(prune, /rather than pruning one at a time/)
        assert.doesNotMatch(reset, /\*\*Stage all batches\*\*/)
    })

    it("renders CP-045 status and position wording byte-exactly", () => {
        const rendered = renderSystemPrompt(allTools)
        // CP-ctx-047 Block 5 (E-04): the opening clause was rewritten because `pos ~N%` is no
        // longer the only place a position appears — it is now an `enumerate` row's field, beside
        // `<context-topology>`'s bands. Everything from "refining it rebuilds" onward is
        // BYTE-UNCHANGED, which is the point of keeping this pin exact rather than loosening it to
        // a regex: Block 5 was licensed to replace one sentence opening and nothing else.
        const positionSentence =
            "**Sequence by reprocessing cost.** An item's position — its band in `<context-topology>`, or `pos ~N%` on an `enumerate` row — marks how deep it sits from your context's foundation, a re-processing cost: refining it rebuilds everything from that depth forward, so the earliest items anchor a stable foundation while recent ones are nearly free to touch."
        const statusLine =
            "1. **Environmental status** — `[context: <used>/<limit> tokens (N%) | ~NK before model input limit]`: your usage as ICM last measured it — every management step when a figure is available; outside management, at the cadence your configuration sets. `icm-cmd context-status` returns a current figure on demand."

        assert.ok(rendered.includes(positionSentence), "position-hint disambiguation is exact")
        assert.ok(rendered.includes(statusLine), "environmental-status passage is exact")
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

    it("renders the Attribution exemplar handles byte-exactly", () => {
        const rendered = renderSystemPrompt(allTools)
        const exemplarClause =
            "A bare `WORK PHASE` line, a `[context: ...]` readout, or an `ICM ·` directive is ICM addressing you through its own surfaces"

        assert.ok(rendered.includes(exemplarClause), "Attribution recognition handles are exact")
        assert.doesNotMatch(rendered, /A bare `WORK PHASE` line, a `\[context: N%\]` readout/)
    })

    it("gates the execute-management tools-list line with the derived management-tool flag", () => {
        const withoutTools = renderSystemPrompt({
            distill: false,
            compress: false,
            prune: false,
            contextAwareness: true,
            modeOptimize: true,
        })
        assert.doesNotMatch(withoutTools, /`execute-management`:/)

        const withPrune = renderSystemPrompt({
            distill: false,
            compress: false,
            prune: true,
            contextAwareness: true,
            modeOptimize: true,
        })
        assert.match(withPrune, /`execute-management`:/)
    })

    it("renders the updated sequencing, close, mode, and reset wording", () => {
        const optimize = renderSystemPrompt(allTools)
        const cyclic = renderSystemPrompt({ ...allTools, modeOptimize: false })
        const reset = renderResetPrompt()

        assert.match(
            optimize,
            /Let signal value lead — position never decides what \*deserves\* refinement, only what the refinement costs: the deepest item you stage sets where the queue's single application rebuilds from; when a recent item serves as well as a deep one, prefer it\./,
        )
        assert.match(
            optimize,
            /Below the capacity-threshold, it closes at the first of these: you execute your management queue; a turn ends in which you used a management tool; six consecutive steps pass with neither management-tool use nor promotion; or your context falls below half of what it held when the phase began\. A queue still staged when the phase closes is discarded — queued work applies only when you execute it\./,
        )
        assert.match(
            cyclic,
            /Plan and queue your management within a single turn\. After each queued operation, note the planned-savings feedback and decide whether more is warranted: does the plan preserve what current and future work need and recover enough capacity to keep working effectively\? When the plan is complete, review the queue and execute\./,
        )
        assert.match(
            optimize,
            /ICM's management tools — extract-distill, compress, prune, and execute-management — are licensed \*only\* during a management phase/,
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

        assert.match(system, /`<icm-id>` tags on each message/)
        assert.match(compress, /tagged with `<icm-id>`/)
        assert.match(compress, /Find them in `<icm-id>` tags/)
        assert.match(systemGenerated, /<icm-id>/)
        assert.match(compressGenerated, /<icm-id>/)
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

    it("system.md carries the per-output extract-vs-prune gate (Change 13) and no `icm-cmd reset` mention (DD-7)", () => {
        const system = renderSystemPrompt(allTools)
        assert.match(
            system,
            /Make this a per-output determination for content-bearing outputs — file reads especially/,
            "line-15 per-output gate present",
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
    it("the address legend scopes the classes and compress keeps its range boundary (Block 1)", () => {
        const system = renderSystemPrompt(allTools)

        assert.doesNotMatch(system, /manageable-outputs/, "the retired list tag must not return")

        assert.match(
            system,
            /`<context-topology>` reports the estimated tokens in your conversation by class and position/,
            "the legend states what it measures",
        )
        assert.match(
            system,
            /`icm-cmd enumerate` lists messages with their totals/,
            "and names the detail surface that carries per-occurrence eligibility",
        )
        // The ref grammar is the scoping the old list description carried: which class each ref
        // addresses. All three arms render because `allTools` enables every body tool.
        assert.match(system, /A message ref is its `<icm-id>` tag, `msgNNNN`\./, "message scale")
        assert.match(system, /A tool output's ref adds the first six characters of its CallID/, "output scale")
        assert.match(system, /An asynchronous Task callback's region ref adds the tag it returned in/, "region scale")
        assert.match(system, /A compressed block is its `bN`\./, "block scale")

        assert.match(
            system,
            /`compress`: Collapse a conversation range into your synthesis using message IDs \(`<icm-id>` tags on each message\) as boundaries\./,
            "compress's range boundary survives on its own tool description",
        )
    })
})
