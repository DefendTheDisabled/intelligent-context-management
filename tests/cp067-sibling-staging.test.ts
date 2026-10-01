import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, toolPart } from "./cp054-production-fixture.js"
import {
    injectedModernRegistry,
    INJECTED_OPUS_ALIAS_IDENTITY,
} from "./cp058-injected-modern-registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation.js"
import { deriveExactCandidateTopologyFromStagedOperation } from "../lib/state/exact-candidate-topology.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression.js"
import { buildQueuedProjectionLines } from "../lib/tools/queue-result.js"
import { countedContributions } from "../lib/state/staged-queue.js"
import { selectedBodyCounter } from "../lib/state/ordinary-accounting.js"

describe("CP-ctx-067 T20–T22 — stage-only sibling valuation", () => {
    for (const [tool, body] of [
        ["read", "large sibling ".repeat(100)],
        ["read", ""],
        ["edit", "edit output"],
        ["write", "write output"],
    ]) {
        it(`T20: ${tool}/${body ? "body" : "empty"} keeps signed sibling relief separate from plannedDelta`, async () => {
            const f = productionFixture()
            f.raw.find((m) => m.info.id === "P")!.parts[1] = toolPart("bodyBB", tool, body, {
                filePath: "x",
                content: "input",
            }) as any
            const result = await f.compress([f.outputRef("keepAA")], "P", "P")
            const op: any = f.state.stagedOps[0]
            const topology = deriveExactCandidateTopologyFromStagedOperation(
                buildRawMessageIndex(f.raw),
                op,
            )
            assert.ok(topology.valid)
            const sibling = createCertifiedSiblingValuer(
                f.state,
                f.raw,
            )(topology.topology.outputEffects)
            assert.equal(op.siblingEstimate, sibling)
            assert.equal(
                op.plannedDelta,
                (op.liveRemoved ?? 0) - (op.liveRemoved === null ? 0 : op.newSummaryTokens),
            )
            if (!body) assert.ok(sibling < 0, "a longer stub must be charged as growth")
            const counter = selectedBodyCounter(f.state)
            await f.execute()
            const applied: any = f.events.findLast((e) => e.message === "Queue executed")!.fields
            const actualSummary = [
                ...deriveCurrentCompressionSnapshot(
                    f.state,
                    buildRawMessageIndex(f.raw),
                ).view.activeBlocks.values(),
            ][0].summary
            const correction = counter.countBatch([actualSummary]) - op.newSummaryTokens
            assert.equal(applied.preAnchorDelta, op.plannedDelta + sibling - correction)
            assert.match(result, /Planned reduction/)
        })
    }
    it("T20 mutation discriminator: application never reads the stage-only sibling estimate", async () => {
        const run = async (poison: boolean) => {
            const f = productionFixture()
            await f.compress([f.outputRef("keepAA")])
            const op: any = f.state.stagedOps[0]
            assert.equal(typeof op.siblingEstimate, "number")
            if (poison) op.siblingEstimate = 987654321
            await f.execute()
            return f.state.contextAwareness.lastTokenCount
        }
        assert.equal(await run(false), await run(true))
    })
    it("T21: the queue count subsumes an extract-distill on a compress's stubbed sibling", async () => {
        const f = productionFixture()
        await f.body("extract-distill", "bodyBB")
        await f.compress([f.outputRef("keepAA")])
        const contributions = countedContributions(f.state.stagedOps, f.raw)
        const expected = f.state.stagedOps.reduce(
            (sum, op: any) =>
                sum +
                contributions.get(op.seq)!.ordinary +
                (op.tool === "compress" ? (op.siblingEstimate ?? 0) : 0),
            0,
        )
        const line = (buildQueuedProjectionLines as any)(f.state, f.config, f.raw)[0]
        const { formatSignedTopologyTokens } = await import("../lib/messages/topology-surface.js")
        assert.match(line, new RegExp(`~${formatSignedTopologyTokens(expected)} planned`))
        assert.equal(contributions.get(f.state.stagedOps[0].seq)!.ordinary, 0)
    })
    it("T22: a bodyless sibling refuses before staging, names its output and offers no queue-clear", async () => {
        const f = productionFixture()
        f.raw.find((m) => m.info.id === "P")!.parts[1] = toolPart("editCC", "edit", "edit output", {
            filePath: "x",
        }) as any
        await f.body("prune", "editCC")
        await f.execute()
        const output = f.outputRef("editCC")
        await assert.rejects(f.compress([f.outputRef("keepAA")], "P", "P"), (error: any) => {
            assert.ok(error.message.includes(output))
            assert.match(error.message, /not queued/)
            assert.doesNotMatch(error.message, /queue-clear|queue is retained|nothing was applied/)
            return true
        })
        assert.equal(f.state.stagedOps.length, 0)
    })
    it("T22: a whole-counter failure names no output and leaves the queue empty", async () => {
        const { registry } = await injectedModernRegistry({
            primitive: (text: string) => {
                if (text.includes("FAIL_SIBLING")) throw new Error("test sibling counter failure")
                return LEGACY_BODY_COUNTER.count(text)
            },
        })
        const f = productionFixture({
            identity: INJECTED_OPUS_ALIAS_IDENTITY,
            ordinaryCounters: registry,
        })
        f.raw.find((m) => m.info.id === "P")!.parts[1] = toolPart(
            "bodyBB",
            "read",
            "FAIL_SIBLING",
        ) as any
        await assert.rejects(f.compress([f.outputRef("keepAA")], "P", "P"), (error: any) => {
            assert.match(error.message, /not queued/)
            assert.doesNotMatch(
                error.message,
                /bodyBB|msg\d+|queue-clear|test sibling counter failure/,
            )
            return true
        })
        assert.equal(f.state.stagedOps.length, 0)
    })
})
