import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { fixture, render, compress, distill, execute, appendExecute, findTool, SUMMARY, DISTILLATION, IDENTITY } from "./cp077-fixture"
import { cold, message, text, toolPart } from "./cp054-production-fixture"
import { saveSessionState } from "../lib/state/persistence"
import { projectOverflow, resolveOverflowCounter } from "../lib/messages/overflow-protection"
import { updateContextUsage, preflightOverflowAccounting, applyQueueOnOverflowPreflight } from "../lib/hooks"
import { collectMessageContents, requiresFullCurrentViewProjection } from "../lib/token-utils"
import { deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management"
import { computeJournalReconciliation } from "../lib/messages/journal-reconciliation"
import { createCompressTool } from "../lib/tools/compress"
import type { WithParts } from "../lib/state/types"
import { observeTestReadingRequest } from "./ordinary-epoch-fixture"

const size = (f: ReturnType<typeof fixture>, messages: WithParts[]): number => {
    const counter = resolveOverflowCounter(f.config, f.raw)
    return messages.reduce((n, m) => n + collectMessageContents(m).reduce((sum, value) => sum + counter.count(value), 0), 0)
}
function highCapacity(f: ReturnType<typeof fixture>) {
    f.state.contextAwareness.lastTokenCount = 150_000
    f.state.contextAwareness.usableCapacity = f.state.modelInputLimit = f.state.modelContextLimit = 1_000_000
    f.state.requestContext = { servingModel: { providerID: "openai", modelID: "gpt-5.5", apiModelID: "gpt-5.5" }, requestOnly: "refuse" } as any
}

describe("CP077 E1 — reverse-direction projection", () => {
    for (const enabled of [true, false]) {
        it(`T-20 feature-off cold restart full-projects, earns a reading, and re-arms after undo (ordinary=${enabled})`, async () => {
            const f = fixture(); highCapacity(f)
            const summary = SUMMARY.repeat(40)
            ;(f.raw.find((m) => m.info.id === "R1")!.parts[0] as any).text = SUMMARY.repeat(45)
            await compress(f, summary); await execute(f)
            await f.freshReading(size(f, render(f, f.raw)))
            assert.ok(await saveSessionState(f.state, f.logger, f.raw))
            const loaded = await cold(f)
            loaded.config = { ...loaded.config, tools: { ...loaded.config.tools, settings: {
                ...loaded.config.tools.settings, appliedCallPlaceholders: false,
            } }, contextAwareness: { ...loaded.config.contextAwareness, enabled } }
            loaded.state.modelInputLimit = loaded.state.modelContextLimit = loaded.state.contextAwareness.usableCapacity = 1_000_000
            loaded.state.modelLimitsFor = { ...IDENTITY }
            loaded.state.requestContext = f.state.requestContext
            // Cold v7 state deliberately does not save a modern reading-derived scalar. The
            // production binder installs that reading before projection on BOTH configurations.
            updateContextUsage(loaded.state, loaded.config, loaded.logger, f.raw,
                deriveCurrentCompressionSnapshot(loaded.state, f.raw).view.omittedMessageIds, false)
            preflightOverflowAccounting(loaded.state, loaded.config, loaded.logger, f.raw)
            const view = render(loaded, f.raw)
            const projection = projectOverflow(loaded.state, loaded.config, view, new Set())!
            assert.ok(projection)
            const real = size(f, view)
            assert.ok(projection.projected >= real, `first off projection ${projection.projected} must cover ${real}`)
            assert.equal(requiresFullCurrentViewProjection(loaded.state, view), true)
            assert.ok(projection.components.postReadingGrowth > summary.length / 20, "not a zero-growth/full-view assertion")
            const earned = message("off-earned", Date.now() + 1, [{ id: "off-earned-finish", type: "step-finish" }])
            Object.assign(earned.info, { sessionID: loaded.state.sessionId, providerID: IDENTITY.providerId,
                modelID: IDENTITY.modelId, tokens: { input: real, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })
            const withEarned = [...f.raw, earned]
            await observeTestReadingRequest(loaded.state, "off-earned", IDENTITY)
            updateContextUsage(loaded.state, loaded.config, loaded.logger, withEarned,
                deriveCurrentCompressionSnapshot(loaded.state, withEarned).view.omittedMessageIds, false)
            preflightOverflowAccounting(loaded.state, loaded.config, loaded.logger, withEarned)
            const earnedView = render(loaded, withEarned)
            assert.equal(requiresFullCurrentViewProjection(loaded.state, earnedView), false)
            assert.ok(projectOverflow(loaded.state, loaded.config, earnedView, new Set())!.components.postReadingGrowth < projection.components.postReadingGrowth)
            updateContextUsage(loaded.state, loaded.config, loaded.logger, f.raw,
                deriveCurrentCompressionSnapshot(loaded.state, f.raw).view.omittedMessageIds, false)
            preflightOverflowAccounting(loaded.state, loaded.config, loaded.logger, f.raw)
            assert.equal(requiresFullCurrentViewProjection(loaded.state, view), true, "undo removed the earned reading; cutoff was never cleared")
            assert.ok(projectOverflow(loaded.state, loaded.config, view, new Set())!.projected >= real)
        })
    }

    it("T-20 a hidden pre-process reading cannot become earned merely by returning to the view", async () => {
        const f = fixture(); await compress(f); await execute(f)
        f.config.tools.settings.appliedCallPlaceholders = false
        const visible = render(f, f.raw)
        const old = message("hidden-old-reading", 9_000, [{ id: "hidden-old-finish", type: "step-finish" }])
        Object.assign(old.info, { tokens: { input: 1000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })
        const now = Date.now
        try {
            Date.now = () => 10_000
            assert.equal(requiresFullCurrentViewProjection(f.state, visible, f.config), true)
            assert.equal(requiresFullCurrentViewProjection(f.state, [...visible, old]), true,
                "pre-process reading is older than the first-transform clock, even when absent at seeding")
        } finally { Date.now = now }
    })

    for (const kind of ["compress", "extract-distill", "overflow-compress", "overflow-extract-distill"] as const) {
        it(`T-21 sticky baseline undo prices surviving author input, not deleted B (${kind})`, async () => {
            const f = fixture(); highCapacity(f)
            // A real pre-A reading survives the contiguous undo. The NEWER post-A reading and B do not.
            // It is AFTER the authoring call, not before it. Otherwise the ordinary
            // post-reading tail already counts that full input and masks a missing undo term.
            const old = f.raw.find((m) => m.info.id === "compress-author")!
            Object.assign(old.info, { tokens: { input: 150_000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })
            // A later step's reading includes the earlier-step authoring call. A lone finish
            // gives anchorPartSide no such evidence and conservatively counts every tool at
            // the anchor again (CP-ctx-058 L9-R1), which would mask the missing restoration.
            old.parts.push({ id: "old-later-step", type: "step-start" } as any,
                { id: "old-finish", type: "step-finish" } as any)
            await f.own("compress-author")
            const summary = SUMMARY.repeat(40)
            const isDistill = kind.includes("extract-distill")
            const author = isDistill ? "distill-call" : "compress-call"
            if (isDistill) {
                // CP's asymmetric case: authored distillation is much longer than its replaced raw output.
                findTool(f.raw, "bodyBB").state.output = "tiny raw output"
                await distill(f, [{ id: f.outputRef("bodyBB"), distillation: summary }])
            } else {
                ;(f.raw.find((m) => m.info.id === "R1")!.parts[0] as any).text = SUMMARY.repeat(45)
                await compress(f, summary)
            }
            if (kind.startsWith("overflow-")) {
                // chat.params provenance for the tail's request exists in the real host. The
                // fixture's accepted binding alone is not that per-request observation.
                await f.own("execute-author")
                f.state.contextAwareness.lastTokenCount = 999_999
                assert.ok(applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set()))
            } else await execute(f)
            const renderedA = render(f, f.raw)
            const placeholder = findTool(renderedA, author).state.input
            assert.ok(JSON.stringify(placeholder).length < summary.length / 2)
            await f.freshReading(size(f, renderedA))

            // B removes A's product but leaves A's authoring call. This removes the old block's
            // accidental safety cushion, making the new input-restoration term discriminate.
            const bId = "B-author"
            const args = { topic: "B", content: { startId: isDistill ? f.ref("P") : "b1",
                endId: isDistill ? f.ref("P") : "b1", summary: "A small successor preserving the current conclusion." },
                ...(isDistill ? {} : { replace: ["b1"] }) }
            f.raw.push(message(bId, 100, [toolPart("B-call", "compress", "", args)]))
            Object.assign(f.raw.at(-1)!.info, { sessionID: f.state.sessionId, providerID: IDENTITY.providerId, modelID: IDENTITY.modelId })
            f.ready(); await f.own(bId)
            const staged: any = await createCompressTool(f.context).execute(args, f.callContext(bId, "B-call"))
            assert.ok(!staged?.isError, JSON.stringify(staged))
            const applied: any = await appendExecute(f, "B-execute")
            assert.ok(!applied?.isError, JSON.stringify(applied))
            assert.ok(f.state.contextAwareness.postManagementBaseline?.active)

            // For a request-tail A, undo removes its tail part but preserves its authoring prefix.
            // Explicit A is undone by removing its execute message and everything after it.
            if (kind.startsWith("overflow-")) {
                const record: any = isDistill ? f.state.outputAuthority.outputs.revisions.bodyBB.revisions[0] : f.state.outputAuthority.records[0]
                const boundary = record.commit
                assert.equal(boundary.kind, "request-tail")
                const end = f.raw.findIndex((m) => m.info.id === boundary.messageId)
                f.raw = f.raw.slice(0, end + 1)
                f.raw[end].parts = f.raw[end].parts.filter((p) => p.id !== boundary.tailPartId)
            } else f.raw = f.raw.slice(0, f.raw.findIndex((m) => m.info.id === "execute-author"))
            assert.ok(findTool(f.raw, author), "A author survives")
            assert.equal(findTool(f.raw, "B-call"), undefined, "B author deleted; contributes zero")
            const snapshot = deriveCurrentCompressionSnapshot(f.state, f.raw)
            updateContextUsage(f.state, f.config, f.logger, f.raw, snapshot.view.omittedMessageIds, false)
            assert.equal(f.state.contextAwareness.lastTokenCountProvenance, "derived", "the newer B baseline still HOLDs")
            const counter = resolveOverflowCounter(f.config, f.raw)
            const journal = computeJournalReconciliation({ state: f.state, messages: f.raw, counter,
                cutoff: { messageId: old.info.id, partId: "old-finish" } })
            const withoutCallInputs = computeJournalReconciliation({ state: f.state, messages: f.raw, counter,
                cutoff: { messageId: old.info.id, partId: "old-finish" }, appliedCallPlaceholders: false })
            const pairDelta = counter.count(JSON.stringify(findTool(f.raw, author).state.input)) - counter.count(JSON.stringify(placeholder))
            assert.ok(pairDelta > 1000, "substantial restored call input")
            const view = render(f, f.raw)
            const real = size(f, view)
            const projection = projectOverflow(f.state, f.config, view, snapshot.view.omittedMessageIds)!
            assert.ok(projection)
            assert.ok(projection.projected >= real, `projected=${projection.projected} real=${real} growth=${journal.compressionUndoGrowth}`)
            assert.equal(journal.compressionUndoGrowth - withoutCallInputs.compressionUndoGrowth, pairDelta,
                "exactly one surviving authoring input, with no charge for deleted B or already-charged whole messages")
            assert.ok(journal.compressionUndoGrowth >= pairDelta)
            assert.ok(f.state.overflowBoundEffects.growthCharge >= pairDelta, "new term reaches the sticky-baseline projection path")
        })
    }
})
