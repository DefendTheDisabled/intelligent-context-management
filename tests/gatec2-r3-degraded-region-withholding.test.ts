import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, observe, message, cold } from "./cp054-production-fixture.js"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { CLAUDE_MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
import { setContextCount } from "../lib/state/context-count.js"
import { createDistillTool } from "../lib/tools/distill.js"
import { createPruneTool } from "../lib/tools/prune.js"
import {
    callbackEnvelopePrefix,
    callbackEnvelopeSuffix,
    classifyAsyncCallbacks,
} from "../lib/messages/async-task-return.js"

/**
 * Gate C re-audit — R3: a region operation on the DEGRADED (unbound / CB-3) route was a phantom
 * saving. It reported one applied extract-distill, credited 9,985 tokens in both currencies,
 * moved the context count 19,999 -> 10,014, cleared the queue and armed a baseline — while
 * installing nothing. The callback stayed byte-identical to raw, and a cold restore faithfully
 * preserved that: the false credit was durable and the content never changed.
 *
 * MECHANISM. Only `installBoundCommit` writes `manage.regionRevisions` / `regionEvidence`, which
 * is what the sibling materializer (`writeCanonicalAsyncRegions`) renders a region from.
 * `buildDegradedCommitCandidate`'s effect loop has arms for compress, synchronous extract-distill
 * (`"callID" in op`) and synchronous prune (`"callIDs" in op`) — and no region arm. Its
 * withholding correction covered block removals only.
 *
 * THE DISPOSITION IS WITHHOLDING, NOT FABRICATION. CB-3 carries no commit boundary, so an
 * unanchored region revision would assert a survival claim no commit backs; the review's own
 * recommendation offers withholding as the alternative and this is the branch taken. So the
 * assertions below are that the operation earns ZERO credit, ZERO count effect and is reported
 * as not applied — NOT that a replacement appears. The exact route is the confusable control:
 * same tool, same target, same staged saving, opposite outcome, discriminated only by boundness.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const CHILD = "ses_child00000000000000000000000000"

async function fixture() {
    const selected = createOrdinaryBodyCounter(
        SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
        (t) => LEGACY_BODY_COUNTER.count(t) + 1,
    )
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: { info() {}, debug() {}, warn() {}, error() {} } as any,
        registrations: CLAUDE_MODEL_REGISTRATIONS,
        selectedCounterLoader: async () => selected,
    })
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    setContextCount(f.state, {
        count: 19_999,
        usagePct: 100,
        provenance: "measured",
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    return f
}

/** A real classified async callback: Task-start stub in R1, callback message after it. */
function addRegion(f: any): string {
    const start: any = {
        id: "p-startCC",
        type: "tool",
        callID: "startCC",
        tool: "task",
        state: {
            status: "completed",
            input: {},
            output:
                `<task id="${CHILD}" state="running">\n<summary>Async task started</summary>\n` +
                `<task_status>\nThe task is running asynchronously. Follow the Async Task Protocol.\n</task_status>\n</task>`,
            title: "task",
            metadata: { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: f.state.sessionId },
            time: { start: 1, end: 2 },
        },
    }
    f.raw.find((m: any) => m.info.id === "R1").parts.push(start)
    const cb: any = message(
        "callback",
        3,
        [
            {
                id: "prt_callback",
                type: "text",
                synthetic: true,
                text:
                    callbackEnvelopePrefix(CHILD, "completed") +
                    "RAW REGION BODY ".repeat(2000) +
                    callbackEnvelopeSuffix("completed"),
            },
        ],
        "user",
    )
    Object.assign(cb.info, {
        sessionID: f.state.sessionId,
        providerID: IDENTITY.providerId,
        modelID: IDENTITY.modelId,
        model: { providerID: IDENTITY.providerId, modelID: IDENTITY.modelId },
    })
    f.raw.splice(3, 0, cb)
    f.ready()
    f.state.messageRefs.byRef.set("msg9000", "callback")
    f.state.messageRefs.byRawId.set("callback", "msg9000")
    assert.equal(
        classifyAsyncCallbacks(f.raw).get("callback")?.kind,
        "classified",
        "fixture: the producer shape really classifies as an async callback",
    )
    return "msg9000-task_result"
}

const callbackText = (f: any, raw = f.raw): string =>
    (observe(f, raw).model.find((m: any) => m.info.id === "callback")!.parts[0] as any).text

async function stageRegionDistill(f: any, ref: string) {
    f.ready()
    await f.own("body-author")
    return createDistillTool(f.context).execute(
        { targets: [{ id: ref, distillation: "SMALL REGION" }] },
        f.callContext("body-author", "distill-call"),
    )
}

async function stageRegionPrune(f: any, ref: string) {
    f.ready()
    await f.own("body-author")
    return createPruneTool(f.context).execute(
        { ids: [ref] },
        f.callContext("body-author", "prune-call"),
    )
}

describe("Gate C2 R3 — an unbound region operation is withheld, never credited", () => {
    it("CONFUSABLE CONTROL exact route: the same operation installs, renders and credits", async () => {
        const f = await fixture()
        const ref = addRegion(f)
        const staged: any = await stageRegionDistill(f, ref)
        assert.ok(!staged?.isError, `fixture: region distill staged (${JSON.stringify(staged)?.slice(0, 300)})`)
        const op: any = f.state.stagedOps[0]
        assert.ok(op.plannedDelta > 1000, `fixture: a substantial real reduction (${op.plannedDelta})`)

        const result: any = await f.execute(true)

        assert.equal(Object.keys(f.state.manage.regionRevisions).length, 1, "the region journal is installed")
        assert.match(callbackText(f), /SMALL REGION/, "the replacement actually renders")
        assert.equal(f.state.stats.totalManageTokens, op.plannedDelta, "the exact route credits its saving")
        assert.match(String(result?.output ?? result), /1 operations applied/, "reported as applied")
        assert.ok(
            f.state.contextAwareness.lastTokenCount! < 19_999,
            `the count moves on the exact route (${f.state.contextAwareness.lastTokenCount})`,
        )
    })

    it("degraded route: zero credit, zero count effect, reported as not applied", async () => {
        const f = await fixture()
        const ref = addRegion(f)
        const before = callbackText(f)
        const staged: any = await stageRegionDistill(f, ref)
        assert.ok(!staged?.isError, "fixture: region distill staged")
        const op: any = f.state.stagedOps[0]
        // FIXTURE GUARD — vacuous unless a real saving was staged and would have been credited.
        assert.ok(op.plannedDelta > 1000, `fixture: a substantial staged saving (${op.plannedDelta})`)

        const result: any = await f.execute(false)

        assert.deepEqual(Object.keys(f.state.manage.regionRevisions), [], "nothing was installed")
        assert.equal(callbackText(f), before, "the callback is byte-identical to raw")
        assert.equal(f.state.stats.totalManageTokens, 0, "a replacement never written earns no credit")
        assert.equal(
            f.state.contextAwareness.lastTokenCount,
            19_999,
            "the context count must not move for content that did not change",
        )
        assert.match(String(result?.output ?? result), /0 operations applied/, "truthfully reported as not applied")
        assert.doesNotMatch(String(result?.output ?? result), /extract-distill/, "no applied line item")
    })

    it("degraded route, region PRUNE: the same withholding, not just extract-distill", async () => {
        const f = await fixture()
        const ref = addRegion(f)
        const before = callbackText(f)
        const staged: any = await stageRegionPrune(f, ref)
        assert.ok(!staged?.isError, `fixture: region prune staged (${JSON.stringify(staged)?.slice(0, 300)})`)
        assert.ok((f.state.stagedOps[0] as any).plannedDelta > 1000, "fixture: a substantial staged saving")

        const result: any = await f.execute(false)

        assert.deepEqual(Object.keys(f.state.manage.regionRevisions), [], "nothing was installed")
        assert.equal(callbackText(f), before, "the callback is byte-identical to raw")
        assert.equal(f.state.stats.totalManageTokens, 0, "no credit for a region prune that never landed")
        assert.match(String(result?.output ?? result), /0 operations applied/, "truthfully reported")
    })

    it("MIXED-CLASS degraded batch: the synchronous prune still applies; only the region is withheld", async () => {
        const f = await fixture()
        const ref = addRegion(f)
        const beforeCallback = callbackText(f)

        // A synchronous prune (which CB-3 DOES have an arm for) plus a region distill.
        const prune: any = await f.body("prune", "bodyBB")
        assert.ok(!prune?.isError, "fixture: synchronous prune staged")
        const distill: any = await stageRegionDistill(f, ref)
        assert.ok(!distill?.isError, "fixture: region distill staged")
        assert.equal(f.state.stagedOps.length, 2, "fixture: both intents are staged")
        const pruneOp: any = f.state.stagedOps.find((o: any) => o.tool === "prune")
        const regionOp: any = f.state.stagedOps.find((o: any) => o.tool === "extract-distill")
        assert.ok(pruneOp.plannedDelta > 0 && regionOp.plannedDelta > 0, "fixture: both carry real savings")

        const result: any = await f.execute(false)

        assert.deepEqual(Object.keys(f.state.manage.regionRevisions), [], "the region installed nothing")
        assert.equal(callbackText(f), beforeCallback, "the callback is byte-identical to raw")
        assert.ok(
            !observe(f, f.raw).output("bodyBB")?.includes("RAW bodyBB"),
            "the synchronous prune DID apply — withholding is per class, not per batch",
        )
        assert.equal(
            f.state.stats.totalManageTokens,
            pruneOp.plannedDelta,
            "credit is exactly the synchronous prune's, with no region contribution",
        )
        assert.match(String(result?.output ?? result), /1 operations applied/, "one of two operations applied")
    })

    it("cold restore preserves each route's actual outcome, and invents nothing", async () => {
        const exact = await fixture()
        const exactRef = addRegion(exact)
        await stageRegionDistill(exact, exactRef)
        await exact.execute(true)
        const exactRestored = await cold(exact)
        assert.match(
            callbackText(exactRestored, exact.raw),
            /SMALL REGION/,
            "the installed region survives restart",
        )

        const degraded = await fixture()
        const degradedRef = addRegion(degraded)
        const rawText = callbackText(degraded)
        await stageRegionDistill(degraded, degradedRef)
        await degraded.execute(false)
        const degradedRestored = await cold(degraded)
        assert.equal(
            callbackText(degradedRestored, degraded.raw),
            rawText,
            "restart does not manufacture the absent replacement",
        )
        const epoch = degraded.state.ordinaryCounterEpoch!
        assert.equal(
            degradedRestored.state.stats.epochTotals?.[epoch]?.totalManageTokens ?? 0,
            0,
            "the detached persistence projection carries the same zero credit as the live install",
        )
    })
})
