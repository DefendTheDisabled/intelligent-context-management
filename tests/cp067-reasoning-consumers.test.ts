import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { computeLiveRemoved, sumRemovedMessages } from "../lib/tools/compress.js"
import { projectOverflow } from "../lib/messages/overflow-protection.js"
import { cloneStateForValuation, priceDetailedProjectionView } from "../lib/tools/projection-queue-valuation.js"
import { applicationPartition } from "../lib/host/v2/application-accounting.js"
import { updateContextUsage } from "../lib/hooks.js"
import { prepareDegradedCommitCandidate, prepareStagedQueue, valueQueueApplication } from "../lib/state/staged-queue.js"
import { bindPreparedQueue, resolveRequestTailBoundary } from "../lib/state/bind.js"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation.js"
import { resolveQueueCurrencyIdentity } from "../lib/messages/overflow-protection.js"
import { capturePreApplyEvidence } from "../lib/state/reset-eligibility.js"
import { measureMessageTokensFor } from "../lib/tools/compress.js"
import { projectPostInstallState } from "../lib/tools/execute.js"
import { activeOrdinaryCounter, countBody } from "../lib/state/ordinary-accounting.js"
import { loadSessionState } from "../lib/state/persistence.js"
import { setContextCount } from "../lib/state/context-count.js"
import { LEGACY_BODY_PROFILE_ID } from "../lib/state/ordinary-counter-epoch.js"
import { epochBodyDescriptor } from "../lib/state/ordinary-accounting.js"
import { estimatePostAnchorGrowth } from "../lib/state/post-management-baseline.js"
import { buildOverflowProjectionTransaction } from "../lib/messages/overflow-currency.js"
import { computeJournalReconciliation } from "../lib/messages/journal-reconciliation.js"
import { productionFixture, message } from "./cp054-production-fixture.js"
import {
    injectedModernRegistry,
    INJECTED_OPUS_ALIAS_IDENTITY,
} from "./cp058-injected-modern-registry.js"
import { saveSessionState } from "./v1-sidecar-save.js"

const encrypted = (tokens: number | null, parts = 1): any[] => [
    { type: "step-start", id: "r-start" },
    ...Array.from({ length: parts }, (_, i) => ({
        id: `r-${i}`,
        type: "reasoning",
        text: "",
        metadata: { openai: { reasoningEncryptedContent: "x".repeat(81) } },
    })),
    ...(tokens === null
        ? []
        : [{ type: "step-finish", id: "r-finish", tokens: { reasoning: tokens } }]),
]
const removed = (f: ReturnType<typeof productionFixture>) =>
    computeLiveRemoved(f.state, f.config, f.raw, ["R1"], [])!.liveRemoved

describe("CP-ctx-067 T11/T12 — message reasoning components", () => {
    it("T10: a message folded into a block contributes no replay component", () => {
        const f = productionFixture()
        const post = message("folded", 10, encrypted(1000))
        f.raw.push(post)
        const omitted = new Set(["folded"])
        assert.equal(sumRemovedMessages(f.state, omitted, f.raw, omitted), 0)
        const before = projectOverflow(f.state, f.config, f.raw, omitted)!.components
            .postReadingGrowth
        ;(post.parts.at(-1) as any).tokens.reasoning = 0
        assert.equal(
            projectOverflow(f.state, f.config, f.raw, omitted)!.components.postReadingGrowth,
            before,
        )
    })
    it("T11: compress plans and held execute estimates gain exactly 0.8 R", async () => {
        const run = async (tokens: number) => {
            const f = productionFixture()
            f.raw.find((m) => m.info.id === "R1")!.parts.push(...encrypted(tokens, 2))
            const result = await f.compress([f.outputRef("keepAA")])
            const op = f.state.stagedOps[0]
            assert.equal(op.tool, "compress")
            const plan = op.plannedDelta
            assert.match(result, /Planned reduction/)
            await f.execute()
            return { plan, count: f.state.contextAwareness.lastTokenCount! }
        }
        const control = await run(0)
        const replay = await run(1000)
        assert.equal(replay.plan - control.plan, 800)
        assert.equal(control.count - replay.count, 800)
    })
    for (const modern of [true, false]) {
        it(`T11 review MUST-1: non-multiple-of-five R executes and saves whole credits on a ${modern ? "modern" : "legacy"} epoch`, async () => {
            const run = async (tokens: number) => {
                const f = modern
                    ? productionFixture({
                          identity: INJECTED_OPUS_ALIAS_IDENTITY,
                          ordinaryCounters: (await injectedModernRegistry()).registry,
                      })
                    : productionFixture()
                const body = epochBodyDescriptor(f.state.ordinaryCounterEpoch)
                assert.ok(body, "premise: the accepted BODY is countable")
                assert.equal(body.profileId !== LEGACY_BODY_PROFILE_ID, modern)
                f.raw.find((m) => m.info.id === "R1")!.parts.push(...encrypted(tokens))
                await f.compress([f.outputRef("keepAA")])
                const plan = f.state.stagedOps[0].plannedDelta
                assert.match(String(await f.execute()), /Executed/)
                assert.equal(f.state.stagedOps.length, 0)
                assert.ok(
                    await loadSessionState(f.state.sessionId!, f.logger, f.raw),
                    "execute published a decodable sidecar",
                )
                assert.ok(Number.isSafeInteger(plan), "the plan's message-owned credit is whole")
                assert.ok(
                    Number.isSafeInteger(f.state.stats.manageTokenCounter),
                    "the live durable credit is whole",
                )
                assert.ok(Number.isSafeInteger(f.state.stats.totalManageTokens))
                // Execute can close the phase and transfer its credit to the completed total.
                return {
                    plan,
                    credit: f.state.stats.manageTokenCounter + f.state.stats.totalManageTokens,
                }
            }
            const control = await run(0)
            const divisible = await run(1000)
            const nonDivisible = await run(1001)
            assert.equal(divisible.plan - control.plan, 800)
            assert.equal(
                nonDivisible.plan - control.plan,
                800,
                "floor per-message relief, never round up",
            )
            assert.equal(nonDivisible.credit - control.credit, 800)
        })
    }
    // ICM 3.x: v1's `applyQueueOnOverflowPreflight`, which this case drove, was removed from the
    // line; the case now runs the v2 floor's tier-zero primitive chain (`host/v2/floor.ts`
    // `projectQueue`) on a valuation clone, as the floor does, and saves the projected install.
    it("T11 review MUST-1: tier-zero installation with R=1001 leaves a modern epoch saveable", async () => {
        const f = productionFixture({
            identity: INJECTED_OPUS_ALIAS_IDENTITY,
            ordinaryCounters: (await injectedModernRegistry()).registry,
        })
        f.raw.find((m) => m.info.id === "R1")!.parts.push(...encrypted(1001))
        await f.compress([f.outputRef("keepAA")])
        setContextCount(f.state, {
            count: 19_999,
            usagePct: 100,
            provenance: "derived",
            basis: { kind: "carry" },
        })
        const projection = projectOverflow(f.state, f.config, f.raw, new Set())!
        assert.ok(
            projection.projected > projection.triggerThreshold,
            "the actual autoapply trigger is crossed",
        )
        const local = cloneStateForValuation(f.state)
        const prepared = prepareStagedQueue(local, f.raw, f.logger, measureMessageTokensFor(local, new Set()))
        const commitBoundary = resolveRequestTailBoundary(f.raw)
        assert.ok(commitBoundary, "PREMISE: the fixture resolves a request-tail boundary")
        const valuation = { countSummaryTokens: (summary: string) => countBody(activeOrdinaryCounter(local), summary),
            valueCertifiedSiblings: createCertifiedSiblingValuer(local, f.raw) }
        const bound = bindPreparedQueue({ state: local, messages: f.raw, prepared,
            currency: resolveQueueCurrencyIdentity(local, f.config, f.raw), commitBoundary, ...valuation,
            path: "overflow-preflight", logger: f.logger })
        assert.ok(bound, "PREMISE: the tier-zero chain bound an exact commit")
        const ready = prepareDegradedCommitCandidate(local, prepared, bound)
        const effects = valueQueueApplication(ready, bound, valuation, f.logger)
        const evidence = capturePreApplyEvidence(local, f.config.contextAwareness.thresholds.managementPhase, "overflow")
        const installed = projectPostInstallState(local, ready, bound, Date.now(), evidence, f.config, f.raw, effects, () => {})
        assert.equal(installed.stagedOps.length, 0)
        assert.equal(installed.stats.totalManageTokens, effects.totalDelta, "PREMISE: the install credited the removal")
        assert.equal(
            await saveSessionState(installed, f.logger, f.raw),
            true,
            "a later save remains valid after autonomous installation",
        )
        assert.ok(Number.isSafeInteger(installed.stats.manageTokenCounter))
        assert.ok(Number.isSafeInteger(installed.stats.totalManageTokens))
        assert.ok(await loadSessionState(f.state.sessionId!, f.logger, f.raw))
    })
    it("T11: unknown usage earns no removal; model change keeps visible counting", () => {
        const f = productionFixture()
        const m = f.raw.find((m) => m.info.id === "R1")!
        m.parts.push(...encrypted(0))
        const base = removed(f)
        m.parts = m.parts.filter((p) => p.type !== "step-finish")
        assert.equal(removed(f), base)
        m.parts.push(...encrypted(1000))
        ;(m.info as any).modelID = "another-model"
        assert.equal(
            removed(f),
            base + 12,
            "only the additional visible reasoning wrapper is counted",
        )
    })
    it("T11: projection queue views price retained and removed R at the same removal weight", () => {
        const f = productionFixture()
        const m = f.raw.find((m) => m.info.id === "R1")!
        const partition: any = {
            preAnchorMessageIds: new Set(f.raw.map((m) => m.info.id)),
            preAnchorSummaryCarrierIds: new Set(),
            anchorMessageId: "execute-author",
        }
        const counter: any = { kind: "test", count: () => 0, countBatch: () => 0 }
        m.parts.push(...encrypted(0, 3))
        const before = priceDetailedProjectionView(f.state, f.raw, counter, partition, "before").totals
        ;(m.parts.at(-1) as any).tokens.reasoning = 1000
        const replay = priceDetailedProjectionView(f.state, f.raw, counter, partition, "before").totals
        assert.equal(replay.pre - before.pre, 800)
        assert.deepEqual(
            priceDetailedProjectionView(f.state, f.raw, counter, partition, "after").totals,
            replay,
            "a message the queue retains cancels, including its R",
        )
    })
    // Ported from v1's whole-queue P valuation (design C, removed from the 3.x line with v1's tier
    // zero). The views are now priced by the live pricer v2's application accounting calls
    // (`applicationPrice` -> `priceDetailedProjectionView`, no explicit model), partitioned by the
    // live builder, with the serving tuple supplied as v2 supplies it from Core's model facts.
    it("T11: application pricing cancels retained R even when the queue removes the latest user", async () => {
        const run = async (tokens: number, retainedTokens = 3001) => {
            const f = productionFixture()
            f.config.protectedUserMessages = false
            ;(f.raw[0].info as any).model.modelID = "older-model"
            const r1 = f.raw.find((m) => m.info.id === "R1")!
            r1.parts.push(...encrypted(tokens))
            f.raw.find((m) => m.info.id === "R2")!.parts.push(...encrypted(retainedTokens))
            await f.compress([f.outputRef("keepAA"), f.ref("R2")], "R1", "instruction")
            const op = f.state.stagedOps[0]
            assert.equal(op.tool, "compress")
            assert.ok(
                op.manageableMessageIds.includes("instruction"),
                "the latest raw user is really removed",
            )
            assert.ok(
                !op.manageableMessageIds.includes("R2"),
                "the 3,001-token replay is really retained",
            )
            ;(f.state as any).requestContext = {
                ...f.state.requestContext,
                servingModel: { providerID: (r1.info as any).providerID, modelID: (r1.info as any).modelID },
            }
            const after = f.raw.filter((m) => !op.manageableMessageIds.includes(m.info.id))
            const partition = applicationPartition(f.raw, { assistantMessageID: f.raw.at(-1)!.info.id } as any)
            const counter: any = { kind: "test", count: () => 0, countBatch: () => 0 }
            const rawBefore = structuredClone(f.raw)
            const b = priceDetailedProjectionView(f.state, f.raw, counter, partition, "before").totals
            const a = priceDetailedProjectionView(f.state, after, counter, partition, "after").totals
            assert.deepEqual(f.raw, rawBefore, "pricing is read-only")
            const value = {
                totalDelta: b.pre + b.post - (a.pre + a.post),
                preAnchorDelta: b.pre - a.pre,
                postAnchorDelta: b.post - a.post,
                beforeTokens: b.pre + b.post,
                afterTokens: a.pre + a.post,
            }
            return { plan: op.plannedDelta, value }
        }
        const control = await run(0)
        const replay = await run(1000)
        const withoutRetained = await run(1000, 0)
        assert.equal(replay.plan - control.plan, 800)
        assert.equal(replay.value.totalDelta - control.value.totalDelta, 800)
        assert.equal(replay.value.preAnchorDelta - control.value.preAnchorDelta, 800)
        assert.equal(replay.value.postAnchorDelta - control.value.postAnchorDelta, 0)
        assert.equal(
            replay.value.totalDelta,
            withoutRetained.value.totalDelta,
            "retained R cancels across the actual views",
        )
        assert.equal(replay.value.beforeTokens - withoutRetained.value.beforeTokens, 2400)
        assert.equal(replay.value.afterTokens - withoutRetained.value.afterTokens, 2400)
    })
    it("T12: reading anchor's several steps add no R; post-reading multi-part R counts once", () => {
        const f = productionFixture()
        const anchor = f.raw.at(-1)!
        anchor.parts.push(...encrypted(1000, 3), ...encrypted(2000, 2))
        const base = projectOverflow(f.state, f.config, f.raw, new Set())!.components
            .postReadingGrowth
        for (const p of anchor.parts) if (p.type === "step-finish") (p as any).tokens.reasoning = 0
        assert.equal(
            projectOverflow(f.state, f.config, f.raw, new Set())!.components.postReadingGrowth,
            base,
        )
        const post = message("new-reasoning", 10, encrypted(0, 3))
        f.raw.push(post)
        const zero = projectOverflow(f.state, f.config, f.raw, new Set())!.components
            .postReadingGrowth
        ;(post.parts.at(-1) as any).tokens.reasoning = 1000
        assert.equal(
            projectOverflow(f.state, f.config, f.raw, new Set())!.components.postReadingGrowth -
                zero,
            1000,
        )
    })
    it("T12: a held step excludes its anchor and estimates unknown post-anchor usage", () => {
        const f = productionFixture()
        const baseline: any = { anchorMessageId: "execute-author", anchorCreatedAt: 9 }
        f.raw.at(-1)!.parts.push(...encrypted(2000))
        const base = estimatePostAnchorGrowth(f.state, f.raw, baseline, new Set())
        assert.equal(base, 0)
        const post = message("unknown", 10, encrypted(null))
        f.raw.push(post)
        const unknown = estimatePostAnchorGrowth(f.state, f.raw, baseline, new Set())
        post.parts.push({ type: "step-finish", tokens: { reasoning: 0 } } as any)
        assert.equal(unknown - estimatePostAnchorGrowth(f.state, f.raw, baseline, new Set()), 11)
    })
    // fu1 F5 PORT — was "T12: continued projection does not reprice covered R, but reprices usage
    // and eligibility changes". Its covered-R half needed a continued O value's coverage
    // (`transaction.coveredParts`), which 3.x cannot produce (no O value is written), so that half
    // retires with the field. The usage and eligibility repricing it also pinned is live on every
    // 3.x projection and keeps its original expected deltas.
    it("T12: projection reprices post-reading R on usage and eligibility changes", () => {
        const f = productionFixture()
        const post = message("covered", 10, encrypted(1000))
        f.raw.push(post)
        const transaction = buildOverflowProjectionTransaction({
            identity: { providerId: "test", modelId: "test" },
            epoch: f.state.ordinaryCounterEpoch,
            ordinaryEpoch: f.state.ordinaryCounterEpoch,
            heldLegacy: false,
            base: 10_000,
            outgoing: {
                providerId: "test",
                modelId: "test",
                apiModelId: "test-api",
                inputLimit: 20_000,
                contextLimit: 20_000,
            },
        })
        f.state.overflowBoundEffects = { transaction, fullProjectionRequired: true } as any
        const original = projectOverflow(f.state, f.config, f.raw, new Set())!.components
            .postReadingGrowth
        ;(post.parts.at(-1) as any).tokens.reasoning = 1200
        assert.equal(
            projectOverflow(f.state, f.config, f.raw, new Set())!.components.postReadingGrowth -
                original,
            200,
        )
        ;(post.info as any).modelID = "other"
        assert.equal(
            projectOverflow(f.state, f.config, f.raw, new Set())!.components.postReadingGrowth -
                original,
            -1000,
        )
    })
    it("T12: undo-restored messages add full R", async () => {
        const run = async (tokens: number) => {
            const f = productionFixture()
            f.raw.find((m) => m.info.id === "R1")!.parts.push(...encrypted(tokens))
            await f.compress([f.outputRef("keepAA")])
            await f.execute()
            assert.equal(f.state.outputAuthority.records.length, 1)
            f.raw.find((m) => m.info.id === "execute-author")!.parts = []
            return computeJournalReconciliation({
                state: f.state,
                messages: f.raw,
                counter: { kind: "test", count: () => 0, countBatch: () => 0 } as any,
                cutoff: { messageId: "execute-author", partId: "execute-call" },
            }).compressionUndoGrowth
        }
        assert.equal((await run(1000)) - (await run(0)), 1000)
    })
    it("T11: prune/extract-distill on outputs never credit their parent's R", async () => {
        for (const tool of ["prune", "extract-distill"] as const) {
            const run = async (tokens: number) => {
                const f = productionFixture()
                f.raw.find((m) => m.info.id === "P")!.parts.push(...encrypted(tokens))
                await f.body(tool, "bodyBB")
                return f.state.stagedOps[0].plannedDelta
            }
            assert.equal(await run(1000), await run(0))
        }
    })
})
