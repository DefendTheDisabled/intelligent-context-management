import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, observe } from "./cp054-production-fixture.js"
import { computeJournalReconciliation } from "../lib/messages/journal-reconciliation.js"
import { resolveOverflowTokenCounter } from "../lib/token-utils.js"

/**
 * Gate C — B3: exact owner death restores a SURVIVING-PARENT output without charging the
 * restoration against a carried baseline.
 *
 * The v7 representation retraction is correct and is not what this pins: when the exact
 * compress owner dies, the record and its `compress-induced` sibling revision die together
 * and the sibling renders raw again. The ACCOUNTING retraction is what is incomplete.
 *
 * `compressionUndoGrowth` (journal-reconciliation.ts:307-320) charges exactly two things:
 * messages a skipped record would have omitted and that are live again, and predecessor
 * block summaries that render again. A compound-preserved parent P was NEVER omitted, so a
 * sibling pruned inside it by an exact surviving-parent effect is in neither set.
 *
 * The output half misses it too: with the executor gone, `classifyRelation` maps the
 * revision's unlocatable commit to `post-reading` (`:161`), so the backward scan at
 * `:421-426` finds nothing `included-in-reading` and `from` is null; no revision survives so
 * `to` is null; and `:428` `from === to` CONTINUES before any `bodySize` call.
 *
 * Net: the next request carries the sibling's full raw body again while the carried baseline
 * was denominated in the world where it was a short stub — under-projection against the hard
 * model input limit, the one direction section 9.4's prefer-overestimation cannot absorb.
 *
 * Driven through the real public tools on the production fixture rather than a hand-built
 * journal, because the open question this answers is REACHABILITY in production, not whether
 * a synthetic shape can be constructed.
 */

/** o200k — a real overflow counter, as a GPT-family session resolves. */
const counter = resolveOverflowTokenCounter({ modelId: "gpt-5.6" })

/** After P, so a restored body inside P precedes the selected reading (the B3 sequence). */
const CUTOFF = { messageId: "compress-author", partId: "p-compress-call" }

function totalCharge(r: {
    postReadingOutputGrowth: number
    postReadingRegionGrowth: number
    compressionUndoGrowth: number
    restoredOutputGrowth: number
}): number {
    // Gate C re-audit S-B3 split the owner-death restoration out of `postReadingOutputGrowth`
    // into its own `restoredOutputGrowth`, so the caller can scope it to a carried estimate the
    // way it already scopes `compressionUndoGrowth`. The charge this test asserts is unchanged in
    // magnitude and still produced by the same branch — only its field is now separable, which is
    // what makes the scoping testable. Summing all four keeps this regression asserting the total.
    return (
        r.postReadingOutputGrowth +
        r.postReadingRegionGrowth +
        r.compressionUndoGrowth +
        r.restoredOutputGrowth
    )
}

describe("Gate C B3 — exact owner death must charge surviving-parent restoration", () => {
    it("charges the sibling body that returns raw when the exact compress owner dies", async () => {
        const f = productionFixture()

        // (1) Compress the single message P, compound-preserving keepAA. P is retained, so
        //     there are NO omitted messages; bodyBB takes an exact surviving-parent effect.
        const staged: any = await f.compress([f.outputRef("keepAA")], "P", "P")
        assert.ok(!staged?.isError, `fixture: compress staged (${JSON.stringify(staged)?.slice(0, 400)})`)

        // (2) Execute it exactly, from execute-author.
        const applied: any = await f.execute(true)
        assert.ok(!applied?.isError, `fixture: execute applied (${JSON.stringify(applied)?.slice(0, 400)})`)

        // (3) The stub is live and the parent is still rendered: this is the surviving-parent
        //     topology, not a removed-parent one.
        const before = observe(f, f.raw)
        const stubbed = before.output("bodyBB")
        const keptSibling = before.output("keepAA")
        assert.ok(keptSibling !== undefined, "fixture: preserved sibling still rendered")
        assert.ok(stubbed !== undefined, "fixture: pruned sibling still has a rendered part")
        assert.ok(
            !stubbed!.includes("RAW bodyBB"),
            `fixture: bodyBB must be a stub before owner death, got ${stubbed?.slice(0, 120)}`,
        )

        // (4) Tail cleanup past the compress owner: the exact commit boundary dies.
        f.raw = f.raw.filter((m) => m.info.id !== "execute-author")

        // (5) The representation correctly restores bodyBB to raw...
        const after = observe(f, f.raw)
        const restored = after.output("bodyBB")
        assert.ok(
            restored?.includes("RAW bodyBB"),
            `owner death restores the raw body, got ${restored?.slice(0, 120)}`,
        )
        const restoredCost = counter.count(restored!)
        assert.ok(restoredCost > 0, `fixture: the restored body costs tokens (${restoredCost})`)

        // ...but nothing charges it.
        const reconciliation = computeJournalReconciliation({
            state: f.state,
            messages: f.raw,
            counter,
            cutoff: CUTOFF,
        })
        assert.ok(
            totalCharge(reconciliation) >= restoredCost,
            `restored body of ${restoredCost} tokens must be charged against the carried ` +
                `baseline; charged ${totalCharge(reconciliation)} ` +
                `(output ${reconciliation.postReadingOutputGrowth}, ` +
                `compression ${reconciliation.compressionUndoGrowth})`,
        )
    })

    it("CONTROL surviving owner: a live stub is not charged as a restoration", async () => {
        const f = productionFixture()
        const staged: any = await f.compress([f.outputRef("keepAA")], "P", "P")
        assert.ok(!staged?.isError, "fixture: compress staged")
        const applied: any = await f.execute(true)
        assert.ok(!applied?.isError, "fixture: execute applied")

        // No cleanup — the exact owner survives, so the stub stands and nothing was restored.
        const model = observe(f, f.raw)
        assert.ok(
            !model.output("bodyBB")?.includes("RAW bodyBB"),
            "control: bodyBB is still stubbed while its owner lives",
        )

        const reconciliation = computeJournalReconciliation({
            state: f.state,
            messages: f.raw,
            counter,
            cutoff: CUTOFF,
        })
        assert.equal(
            totalCharge(reconciliation),
            0,
            "a surviving exact owner restores nothing and must be charged nothing",
        )
    })

    it("CONTROL never-managed: an untouched session is charged nothing", async () => {
        const f = productionFixture()
        f.ready()
        const reconciliation = computeJournalReconciliation({
            state: f.state,
            messages: f.raw,
            counter,
            cutoff: CUTOFF,
        })
        assert.equal(
            totalCharge(reconciliation),
            0,
            "no management means no restoration and no charge",
        )
    })
})
