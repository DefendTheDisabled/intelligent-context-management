import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { fixture, render, compress, distill, execute, appendExecute, findTool, SUMMARY, DISTILLATION, IDENTITY } from "./cp077-fixture"
import { cold, message, text, toolPart } from "./cp054-production-fixture"
import { projectOverflow, resolveOverflowCounter, resolveStepOverflowCounter, computeAppliedCallFeatureOffCharge } from "../lib/messages/overflow-protection"
import { updateContextUsage } from "../lib/hooks"
import { collectMessageContents, requiresFullCurrentViewProjection, observeAppliedCallFirstTransform,
    requiresAppliedCallFeatureOffCharge, resolveOverflowTokenCounter } from "../lib/token-utils"
import { applyManagement, deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management"
import { computeJournalReconciliation } from "../lib/messages/journal-reconciliation"
import { createCompressTool } from "./kernel-tool-context"
import type { WithParts } from "../lib/state/types"
import { observeTestReadingRequest } from "./ordinary-epoch-fixture"
import { selectedBodyCounter } from "../lib/state/ordinary-accounting"
import { analyzeTokens } from "../lib/commands/context"
import { resolveRemovedMassRepresentation, measureMessageTokensFor } from "../lib/tools/compress"
import { installStagedQueue, prepareDegradedCommitCandidate, prepareStagedQueue, valueQueueApplication } from "../lib/state/staged-queue"
import { bindPreparedQueue, resolveRequestTailBoundary } from "../lib/state/bind"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation"
import { resolveQueueCurrencyIdentity } from "../lib/messages/overflow-protection"
import { activeOrdinaryCounter, countBody } from "../lib/state/ordinary-accounting"
import { saveSessionState } from "./v1-sidecar-save"

/**
 * The overflow arms' applier was v1's tier zero (`applyQueueOnOverflowPreflight`), removed from
 * the 3.x line. This runs the v2 floor's tier-zero bind (`host/v2/floor.ts` `projectQueue`:
 * request-tail boundary, path "overflow-preflight") and installs through the shared
 * `installStagedQueue`, so the request-tail commit these arms undo is the floor's.
 */
function tierZeroApply(f: ReturnType<typeof fixture>) {
    const prepared = prepareStagedQueue(f.state, f.raw, f.logger, measureMessageTokensFor(f.state, new Set()))
    const commitBoundary = resolveRequestTailBoundary(f.raw)
    assert.ok(commitBoundary, "PREMISE: the fixture resolves a request-tail boundary")
    const valuation = { countSummaryTokens: (summary: string) => countBody(activeOrdinaryCounter(f.state), summary),
        valueCertifiedSiblings: createCertifiedSiblingValuer(f.state, f.raw) }
    const bound = bindPreparedQueue({ state: f.state, messages: f.raw, prepared,
        currency: resolveQueueCurrencyIdentity(f.state, f.config, f.raw), commitBoundary, ...valuation,
        path: "overflow-preflight", logger: f.logger })
    assert.ok(bound, "PREMISE: the tier-zero bind produced an exact commit")
    const ready = prepareDegradedCommitCandidate(f.state, prepared, bound)
    return installStagedQueue(f.state, ready, bound, valueQueueApplication(ready, bound, valuation, f.logger), f.logger)
}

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
    // The `false` arm (ordinary=false, 4 cases) is RETIRED (v1-only): it drove v1's overflow-only
    // binder, `preflightOverflowAccounting`, which left the 3.x line (necessity recheck N2). On 3.x an
    // awareness-off session runs the enrolled binder (`host/v2/accounting.ts` forces it on), which is
    // the `true` arm. Its preflight calls were no-ops (that binder returned on enabled=true after
    // the idempotent `observeAppliedCallFirstTransform` updateContextUsage already ran).
    for (const enabled of [true]) {
        it(`T-20 feature-off cold restart prices restored input, earns a reading, and resumes after undo (ordinary=${enabled})`, async (t) => {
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
            const view = render(loaded, f.raw)
            const counter = resolveStepOverflowCounter(loaded.state, loaded.config, f.raw)
            const raw = deriveCurrentCompressionSnapshot(loaded.state, f.raw).raw
            const projection = projectOverflow(loaded.state, loaded.config, view, new Set(), counter, { survivalSource: raw })!
            assert.ok(projection)
            const real = size(f, view)
            assert.ok(projection.projected >= real, `first off projection ${projection.projected} must cover ${real}`)
            assert.ok(projection.projected <= real * 1.10, `first off projection ${projection.projected} exceeds 1.10 times real ${real}`)
            assert.equal(requiresFullCurrentViewProjection(loaded.state, view), false, "off is not the inherited-fork full-view seam")
            const restoration = computeAppliedCallFeatureOffCharge(loaded.state, loaded.config, view, new Set(), counter, raw)
            t.diagnostic(`ordinary=${enabled} P=${counter.kind} offProjected=${projection.projected} presentedBody=${real} restoredInput=${restoration}`)
            assert.ok(restoration > 1000, "a substantial real input restoration, not a zero-charge test")
            assert.equal(requiresAppliedCallFeatureOffCharge(loaded.state, f.raw), true)
            const earned = message("off-earned", Date.now() + 1, [{ id: "off-earned-finish", type: "step-finish" }])
            Object.assign(earned.info, { sessionID: loaded.state.sessionId, providerID: IDENTITY.providerId,
                modelID: IDENTITY.modelId, tokens: { input: real, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })
            const withEarned = [...f.raw, earned]
            await observeTestReadingRequest(loaded.state, "off-earned", IDENTITY)
            updateContextUsage(loaded.state, loaded.config, loaded.logger, withEarned,
                deriveCurrentCompressionSnapshot(loaded.state, withEarned).view.omittedMessageIds, false)
            const earnedView = render(loaded, withEarned)
            assert.equal(requiresAppliedCallFeatureOffCharge(loaded.state, withEarned), false)
            assert.equal(computeAppliedCallFeatureOffCharge(loaded.state, loaded.config, earnedView, new Set(), counter,
                deriveCurrentCompressionSnapshot(loaded.state, withEarned).raw), 0)
            updateContextUsage(loaded.state, loaded.config, loaded.logger, f.raw,
                deriveCurrentCompressionSnapshot(loaded.state, f.raw).view.omittedMessageIds, false)
            assert.equal(requiresAppliedCallFeatureOffCharge(loaded.state, f.raw), true, "undo removed the earned reading; cutoff was never cleared")
            const again = projectOverflow(loaded.state, loaded.config, view, new Set(),
                resolveStepOverflowCounter(loaded.state, loaded.config, f.raw), { survivalSource: raw })!
            assert.ok(again.projected >= real)
            assert.ok(again.projected <= real * 1.10)
        })

        it(`T-20 always-off process never arms after its first transform without records (ordinary=${enabled})`, async () => {
            const f = fixture(); highCapacity(f)
            f.config.contextAwareness.enabled = enabled
            f.config.tools.settings.appliedCallPlaceholders = false
            updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
            render(f, f.raw)
            assert.equal(requiresAppliedCallFeatureOffCharge(f.state, f.raw), false)
            await compress(f); await execute(f)
            const view = render(f, f.raw)
            assert.equal(findTool(view, "compress-call").state.input.content.summary, SUMMARY)
            assert.equal(requiresAppliedCallFeatureOffCharge(f.state, f.raw), false,
                "no-arm is remembered even after authored records appear")
            assert.equal(computeAppliedCallFeatureOffCharge(f.state, f.config, view, new Set(),
                resolveStepOverflowCounter(f.state, f.config, f.raw), deriveCurrentCompressionSnapshot(f.state, f.raw).raw), 0)
        })

        for (const shape of ["compress", "extract-distill"] as const) {
            it(`T-20 U-1 measured-after-undo cold off restart charges the returned author (${shape}, ordinary=${enabled})`, async (t) => {
                const f = fixture(); highCapacity(f)
                const isDistill = shape === "extract-distill"
                const authorMessage = isDistill ? "body-author" : "compress-author"
                const authorCall = isDistill ? "distill-call" : "compress-call"
                if (isDistill) {
                    // Opus U-1 shape: an ED author and its execution are later compressed.
                    ;(f.raw.find((m) => m.info.id === "opening")!.parts[0] as any).text = "earlier working context with ordinary detail ".repeat(3000)
                    findTool(f.raw, "bodyBB").state.output = "raw output body ".repeat(400)
                    await distill(f, [{ id: f.outputRef("bodyBB"), distillation:
                        "Distilled evidence the agent kept from the output, with its qualifications. ".repeat(40) }])
                    await execute(f, true)
                } else {
                    // GPT N2 shape: B covers the author of a surviving long compress A.
                    ;(f.raw.find((m) => m.info.id === "R1")!.parts[0] as any).text = SUMMARY.repeat(45)
                    await compress(f, SUMMARY.repeat(40)); await execute(f)
                }
                const bAuthor = isDistill ? "compress-author" : "B-author"
                const bCall = isDistill ? "compress-call" : "B-call"
                const bExecute = isDistill ? "execute-author" : "B-execute"
                const args = { topic: isDistill ? "K" : "B", content: {
                    startId: f.ref(authorMessage), endId: f.ref(isDistill ? "prior-execute" : authorMessage),
                    summary: isDistill ? SUMMARY : "Temporary summary of the earlier authoring message.",
                } }
                if (isDistill) findTool(f.raw, bCall).state.input = args
                else {
                    f.raw.push(message(bAuthor, 100, [toolPart(bCall, "compress", "", args)]))
                    Object.assign(f.raw.at(-1)!.info, { sessionID: f.state.sessionId,
                        providerID: IDENTITY.providerId, modelID: IDENTITY.modelId })
                }
                f.ready(); await f.own(bAuthor)
                const staged: any = await createCompressTool(f.context).execute(args, f.callContext(bAuthor, bCall))
                assert.ok(!staged?.isError, JSON.stringify(staged))
                const applied: any = isDistill ? await execute(f) : await appendExecute(f, bExecute)
                assert.ok(!applied?.isError, JSON.stringify(applied))
                assert.equal(render(f, f.raw).some((m) => m.info.id === authorMessage), false, "B really omitted A's author")
                const historicalCompressions = f.state.outputAuthority.records.length
                f.raw = f.raw.slice(0, f.raw.findIndex((m) => m.info.id === bExecute))
                const onView = render(f, f.raw)
                assert.ok(onView.some((m) => m.info.id === authorMessage), "undo returned A's author")
                const onInput = findTool(onView, authorCall).state.input
                assert.notDeepEqual(onInput, findTool(f.raw, authorCall).state.input, "A still has a placeholder")

                // Measure AFTER the old undo: no current whole-message restoration is owed.
                await f.freshReading(size(f, onView))
                assert.equal(f.state.contextAwareness.lastTokenCountProvenance, "measured")
                assert.ok(await saveSessionState(f.state, f.logger, f.raw))
                const loaded = await cold(f)
                // No render/preview of this new state may precede setting its startup policy.
                loaded.config = { ...loaded.config, tools: { ...loaded.config.tools, settings: {
                    ...loaded.config.tools.settings, appliedCallPlaceholders: false,
                } }, contextAwareness: { ...loaded.config.contextAwareness, enabled } }
                loaded.state.modelInputLimit = loaded.state.modelContextLimit = loaded.state.contextAwareness.usableCapacity = 1_000_000
                loaded.state.modelLimitsFor = { ...IDENTITY }
                loaded.state.requestContext = f.state.requestContext
                assert.equal(loaded.state.outputAuthority.records.length, historicalCompressions, "the undone historical B record survived persistence")
                const snapshot = deriveCurrentCompressionSnapshot(loaded.state, f.raw)
                assert.equal(snapshot.view.omittedMessageIds.has(authorMessage), false, "current view presents A's author")
                updateContextUsage(loaded.state, loaded.config, loaded.logger, f.raw, snapshot.view.omittedMessageIds, false)
                const view = render(loaded, f.raw)
                const counter = resolveStepOverflowCounter(loaded.state, loaded.config, f.raw)
                assert.equal(loaded.state.contextAwareness.lastTokenCountProvenance, "measured")
                assert.equal(loaded.state.overflowBoundEffects.growthCharge, 0)
                assert.equal(loaded.state.overflowBoundEffects.suppressionCharge, 0)
                const projection = projectOverflow(loaded.state, loaded.config, view, snapshot.view.omittedMessageIds, counter,
                    { survivalSource: snapshot.raw })!
                const real = size(f, view)
                assert.ok(projection.projected >= real, `first off projection ${projection.projected} must cover ${real}`)
                assert.ok(projection.projected <= real * 1.10, `first off projection ${projection.projected} exceeds 1.10 times real ${real}`)
                const charge = computeAppliedCallFeatureOffCharge(loaded.state, loaded.config, view, snapshot.view.omittedMessageIds, counter, snapshot.raw)
                const delta = counter.count(JSON.stringify(findTool(f.raw, authorCall).state.input)) - counter.count(JSON.stringify(onInput))
                assert.equal(charge, delta, "the presented author is charged despite historical omission")
                assert.ok(charge > 70, "the missing charge exceeds the projection's framing cushion")
                t.diagnostic(`U-1 ${shape} ordinary=${enabled} projected=${projection.projected} body=${real} offCharge=${charge} provenance=measured growth=0 suppression=0`)
            })
        }
    }

    it("T-20 a hidden pre-process reading cannot become earned merely by returning to the view", async () => {
        const f = fixture(); await compress(f); await execute(f)
        f.config.tools.settings.appliedCallPlaceholders = false
        const old = message("hidden-old-reading", 9_000, [{ id: "hidden-old-finish", type: "step-finish" }])
        Object.assign(old.info, { tokens: { input: 1000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })
        const now = Date.now
        try {
            Date.now = () => 10_000
            observeAppliedCallFirstTransform(f.state, f.config)
            const visible = render(f, f.raw)
            assert.equal(requiresAppliedCallFeatureOffCharge(f.state, visible), true)
            assert.equal(requiresAppliedCallFeatureOffCharge(f.state, [...visible, old]), true,
                "pre-process reading is older than the first-transform clock, even when absent at seeding")
        } finally { Date.now = now }
    })

    it("T-22 bound counter changes choose the smaller input and each resulting projection covers the request", async (t) => {
        const f = fixture(); highCapacity(f)
        // CP-ctx-088: leaving out this summary shortens the input, so byte length falls, but o200k
        // counts more tokens for `"applied_as":"b1"` than the removed dashes and key cost.
        const authored = "-".repeat(40)
        await compress(f, authored); await execute(f)
        const identities = [
            { providerId: "cp077-unknown", modelId: "cp077-unknown-model", apiModelId: "cp077-unknown-model" },
            IDENTITY,
            { providerId: "cp077-unknown", modelId: "cp077-unknown-model", apiModelId: "cp077-unknown-model" },
        ]
        for (const [i, identity] of identities.entries()) {
            f.state.modelLimitsFor = { ...identity }
            f.state.requestContext = { ...f.state.requestContext, servingModel: {
                providerID: identity.providerId, modelID: identity.modelId, apiModelID: identity.apiModelId,
            } } as any
            const expected = resolveOverflowTokenCounter(identity)
            const nextView = structuredClone(f.raw)
            applyManagement(f.state, f.logger, f.config, nextView, { overflowCounter: expected })
            const requestSize = nextView.reduce((sum, msg) => sum + collectMessageContents(msg)
                .reduce((n, content) => n + expected.count(content), 0), 0)
            const id = `counter-reading-${i}`
            const tokens = { input: requestSize - 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
            const reading = message(id, 100 + i, [{ id: `${id}-start`, type: "step-start" },
                { id: `${id}-finish`, type: "step-finish", tokens }])
            Object.assign(reading.info, { sessionID: f.state.sessionId, providerID: identity.providerId,
                modelID: identity.modelId, tokens })
            f.raw.push(reading)
            await observeTestReadingRequest(f.state, id, identity)
            updateContextUsage(f.state, f.config, f.logger, f.raw,
                deriveCurrentCompressionSnapshot(f.state, f.raw).view.omittedMessageIds, false)
            const counter = resolveStepOverflowCounter(f.state, f.config, f.raw)
            if (i !== 1) {
                assert.equal(counter.kind, "bytelen", "P is the declared unknown-route incumbent, not ordinary E")
                assert.notEqual(counter.kind, selectedBodyCounter(f.state).profileId)
            }
            const stored = findTool(f.raw, "compress-call").state.input
            const full = JSON.stringify(stored)
            // CP-ctx-088 C1: what the call shows when it qualifies.
            const { summary: _summary, ...content } = stored.content
            const hypothetical = { ...stored, content, applied_as: "b1" }
            assert.ok(JSON.stringify(hypothetical).length < full.length, "FIXTURE GUARD: serialized-shorter")
            const falls = counter.count(JSON.stringify(hypothetical)) < counter.count(full)
            assert.equal(falls, i !== 1, "both counter identities discriminate the borderline call")
            const view = render(f, f.raw)
            assert.equal(JSON.stringify(findTool(view, "compress-call").state.input),
                JSON.stringify(falls ? hypothetical : stored))
            const speculative = resolveRemovedMassRepresentation(f.state, f.config, f.raw, ["compress-author"], [])!
            assert.ok(speculative)
            assert.equal(JSON.stringify(findTool(speculative.removedCopy, "compress-call").state.input),
                JSON.stringify(findTool(view, "compress-call").state.input), "subset valuation uses the same P-dependent input form")
            const diagnostic = analyzeTokens(f.state, f.raw, { overflowCounter: counter })
            const fullDiagnostic = analyzeTokens(f.state, f.raw, { overflowCounter: counter, appliedCallPlaceholders: false })
            assert.equal(diagnostic.categoriesUnavailable, null)
            assert.equal(diagnostic.tools !== fullDiagnostic.tools, falls, "context uses P for the form even when its size basis is E")
            const real = view.reduce((sum, msg) => sum + collectMessageContents(msg)
                .reduce((n, content) => n + counter.count(content), 0), 0)
            const projection = projectOverflow(f.state, f.config, view, new Set(), counter,
                { survivalSource: deriveCurrentCompressionSnapshot(f.state, f.raw).raw })!
            assert.ok(projection)
            assert.ok(projection.projected >= real, `counter switch projected=${projection.projected} real=${real}`)
            t.diagnostic(`switch=${i} P=${counter.kind} E=${selectedBodyCounter(f.state).profileId} marker=${falls} projected=${projection.projected} presentedBody=${real}`)
        }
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
                assert.equal(tierZeroApply(f).opCount, 1)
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
            const counter = resolveStepOverflowCounter(f.state, f.config, f.raw)
            const journal = computeJournalReconciliation({ state: f.state, messages: f.raw, counter,
                cutoff: { messageId: old.info.id, partId: "old-finish" } })
            const withoutCallInputs = computeJournalReconciliation({ state: f.state, messages: f.raw, counter,
                cutoff: { messageId: old.info.id, partId: "old-finish" }, appliedCallPlaceholders: false })
            const pairDelta = counter.count(JSON.stringify(findTool(f.raw, author).state.input)) - counter.count(JSON.stringify(placeholder))
            assert.ok(pairDelta > 1000, "substantial restored call input")
            const view = render(f, f.raw)
            const real = size(f, view)
            const projection = projectOverflow(f.state, f.config, view, snapshot.view.omittedMessageIds, counter,
                { survivalSource: snapshot.raw })!
            assert.ok(projection)
            assert.ok(projection.projected >= real, `projected=${projection.projected} real=${real} growth=${journal.compressionUndoGrowth}`)
            assert.equal(journal.compressionUndoGrowth - withoutCallInputs.compressionUndoGrowth, pairDelta,
                "exactly one surviving authoring input, with no charge for deleted B or already-charged whole messages")
            assert.ok(journal.compressionUndoGrowth >= pairDelta)
            assert.ok(f.state.overflowBoundEffects.growthCharge >= pairDelta, "new term reaches the sticky-baseline projection path")
        })
    }
})
