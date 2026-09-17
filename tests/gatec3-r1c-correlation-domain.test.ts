import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, observe, message } from "./cp054-production-fixture.js"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting.js"
import { sumRemovedMessages } from "../lib/tools/compress.js"
import { createDistillTool } from "../lib/tools/distill.js"
import { projectOverflow } from "../lib/messages/overflow-protection.js"
import {
    callbackEnvelopePrefix,
    callbackEnvelopeSuffix,
    classifyAsyncCallbacks,
} from "../lib/messages/async-task-return.js"

/**
 * Gate C re-audit 2 — R1-C: a compress must value a COMMITTED region refinement at the form the
 * request will carry, whether or not the callback's Task-start stub falls inside the range.
 *
 * B1 gave the speculative valuation the authoritative SURVIVAL domain. Correlation was left keyed
 * to the removal subset: `computeLiveRemoved` clones only the removed messages, so a callback
 * whose correlated Task-start stub sits outside that clone never classifies, the canonical region
 * writer skips the uncorroborated record, and the clone keeps its RAW body. The compress then
 * prices bytes a committed refinement had already replaced — in BOTH currencies.
 *
 * THE SAFETY SIGN, corrected. Cycle 2 recorded this residue as "over-states the saving only,
 * never under-states", and treated that as the safe direction. It is neither claim. It is not
 * one-directional — a shrinking refinement over-states the saving, a growing one under-states it
 * — and more importantly an over-stated SAVING is not safe, because the applied baseline
 * SUBTRACTS the saving: over-stating it UNDER-states the remaining context, which is the one
 * direction the model input limit cannot absorb. Measured at an L base of 89,901 where 99,886 was
 * correct. Saving and remaining count are different quantities and only the latter is compared
 * against the limit.
 *
 * The fix is the domain, not a bound: `computeLiveRemoved` supplies `preManagementClassifications`
 * from the authoritative transcript, exactly as it already supplies `speculativeSurvivalSource`.
 * The removal subset remains the counted population, and no raw-body fallback is introduced.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const CHILD = "ses_child00000000000000000000000000"
const BASE = 100_000

async function fixture() {
    const { registry } = await injectedModernRegistry()
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    // A measured count WITH its legacy counterpart, before any execute. Without it the first
    // application arms a cumulative baseline from a derived count that has no counterpart and
    // `currentLegacyPathCount` throws — a fixture defect, not a product one.
    setContextCount(f.state, {
        count: 19_999,
        usagePct: 100,
        provenance: "measured",
        basis: { kind: "establish" },
    })
    return f
}

/** Task-start stub in R1; callback message immediately after it. */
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
        "fixture: the producer shape really classifies",
    )
    return "msg9000-task_result"
}

async function distillRegion(f: any, ref: string, text: string) {
    f.ready()
    await f.own("body-author")
    return createDistillTool(f.context).execute(
        { targets: [{ id: ref, distillation: text }] },
        f.callContext("body-author", "distill-call"),
    )
}

const SMALL = "SMALL REGION"
const GROWN = "GROWN REGION BODY ".repeat(5000)

/**
 * Commit a region refinement, then compress a range, and report what the batch actually charged
 * against what the same rendered removal is worth through the full certified presentation.
 */
async function run(opts: { text: string; start: string; end: string; removed: string[]; commit?: boolean }) {
    const f = await fixture()
    const ref = addRegion(f)
    if (opts.commit !== false) {
        await distillRegion(f, ref, opts.text)
        // Executed from `prior-execute` — outside every range compressed below.
        await f.execute(true, true)
    }
    const presented = observe(f, f.raw).model
    const removed = new Set(opts.removed)
    const expectedM = sumRemovedMessages(f.state, removed, presented, new Set(), activeOrdinaryCounter(f.state))
    const expectedL = sumRemovedMessages(f.state, removed, presented, new Set(), f.state.ordinaryCounters.legacy)
    setContextCount(f.state, {
        count: BASE,
        usagePct: 10,
        provenance: "measured",
        basis: { kind: "establish" },
    })
    await f.compress([], opts.start, opts.end)
    const op: any = f.state.stagedOps.at(-1)
    assert.deepEqual([...op.manageableMessageIds].sort(), [...removed].sort(), "fixture: the intended removal set")
    await f.execute(true)
    const summary = f.state.compressSummaries.at(-1)!.summary
    // ⚠ CP-ctx-058 L6b — THE `L` TERMS CHANGED ROLE, THEY DID NOT SIMPLY LEAVE.
    //
    // `stagedL` read `op.legacyTokens.removed` and `actualL` read
    // `ordinaryCounterpart.current.legacyCount`. §5.5 row 3 retires the per-target legacy
    // valuation and §5.5 row 1 retires the witness, so neither OBSERVATION exists: a comparison
    // with one operand is not a weakened comparison, it is no comparison, and both retire.
    //
    // `expectedL` / `correctL` SURVIVE, because the registry's Claude-2 counter survives — and
    // they now serve the duty the pair used to serve implicitly. They are a CONFUSABLE FOIL: a
    // second, genuinely different price for the identical removal set and view. Every equality
    // below is guarded by `notEqual(…M, …L)`, so none of them can pass on a path that counted in
    // the discarded currency. Without the foil `actualM === correctM` would be satisfiable by two
    // counters that happen to agree, which is the degeneracy this suite exists to exclude.
    return {
        f,
        stagedM: op.liveRemoved as number,
        expectedM,
        expectedL,
        correctM: BASE - expectedM + activeOrdinaryCounter(f.state).count(summary),
        correctL: BASE - expectedL + f.state.ordinaryCounters.legacy.count(summary),
        actualM: f.state.contextAwareness.lastTokenCount!,
        projectedBase: projectOverflow(f.state, f.config, observe(f, f.raw).model, new Set())!.components.baseTokens,
    }
}

describe("Gate C3 R1-C — committed region valuation is correlation-domain independent", () => {
    for (const [label, text] of [["shrinking", SMALL], ["growing", GROWN]] as const) {
        it(`stub OUTSIDE the range, ${label} refinement: the valuation and the base are exact`, async () => {
            const r = await run({ text, start: "callback", end: "R2", removed: ["callback", "R2"] })

            // The foil guard sits on the STAGED figure, which is where it discriminates. Measured
            // at this fixture: eM=140 / eL=139 (shrinking), 30138 / 30137 (growing) — the two
            // counters differ by exactly one token on the removal set, which for exact-integer
            // equality is sufficient to exclude the wrong counter.
            assert.notEqual(r.expectedM, r.expectedL, "fixture: the foil prices the removal set differently")
            assert.equal(r.stagedM, r.expectedM, "M values the committed region, not the raw body it replaced")
            assert.equal(r.actualM, r.correctM, "the applied ordinary count is exact")
            // CP-ctx-058 L6b RE-AIMED THIS FROM `correctL` TO `correctM`, and the change is the
            // behaviour rather than the test. The overflow base used to be denominated in the twin
            // (`currentLegacyPathCount` fed sweep's, preflight's and execute's bases); §5.5 row 1
            // retires that function, and every base is now denominated in the ONE selected
            // currency. The duty — the base inherits no duplicate removed-body credit — is
            // unchanged.
            //
            // ⚠ MEASURED RATHER THAN ASSUMED, AND IT SAYS SOMETHING ABOUT THE OLD ASSERTION TOO:
            // at this fixture `correctM === correctL` exactly (99886 / 69888), because the two
            // counters differ by 1 on the removal set AND by 1 on the summary, and the two
            // differences cancel. So the superseded `projectedBase === correctL` was equally
            // satisfied by `correctM` and never discriminated the base's currency at all. The
            // re-aim is therefore currency-neutral here by arithmetic, not by argument — the
            // discrimination this file genuinely carries is the staged-figure guard above.
            assert.equal(r.projectedBase, r.correctM, "the overflow base inherits no duplicate removed-body credit")
            // The corrected safety statement: never BELOW the correct remaining count. An
            // over-stated saving is an under-stated remaining context, which is the direction the
            // hard model input limit cannot absorb.
            assert.ok(r.actualM >= r.correctM, `the count must never under-state (${r.actualM} vs ${r.correctM})`)
            assert.ok(r.projectedBase >= r.correctM, "projection base must never under-state")
        })
    }

    it("stub INSIDE the range: unchanged, and still exact", async () => {
        const r = await run({ text: SMALL, start: "R1", end: "R2", removed: ["R1", "P", "callback", "R2"] })
        assert.notEqual(r.expectedM, r.expectedL, "fixture: the foil discriminates")
        assert.equal(r.stagedM, r.expectedM)
        assert.equal(r.actualM, r.correctM)
    })

    it("CONTROL unmanaged region: raw is the correct price, stub outside", async () => {
        const r = await run({ text: SMALL, start: "callback", end: "R2", removed: ["callback", "R2"], commit: false })
        assert.equal(r.stagedM, r.expectedM, "nothing was committed, so raw IS the certified form")
        assert.ok(r.stagedM > 10_000, "fixture: the unmanaged callback is genuinely large")
        assert.notEqual(r.expectedM, r.expectedL, "fixture: the foil discriminates the staged figure")
        assert.equal(r.actualM, r.correctM)
    })

    it("CONTROL dead executor: a genuinely absent executor still prices raw", async () => {
        // The correlation repair must not become "assume every committed revision renders".
        const f = await fixture()
        const ref = addRegion(f)
        await distillRegion(f, ref, SMALL)
        await f.execute(true, true)
        f.raw = f.raw.filter((m: any) => m.info.id !== "prior-execute")

        const presented = observe(f, f.raw).model
        const removed = new Set(["callback", "R2"])
        const expectedM = sumRemovedMessages(f.state, removed, presented, new Set(), activeOrdinaryCounter(f.state))
        assert.ok(expectedM > 10_000, "fixture: owner death restored the raw callback body")
        setContextCount(f.state, {
            count: BASE,
            usagePct: 10,
            provenance: "measured",
            basis: { kind: "establish" },
        })
        await f.compress([], "callback", "R2")
        const op: any = f.state.stagedOps.at(-1)
        assert.equal(op.liveRemoved, expectedM, "a dead commit is priced at raw, correlation notwithstanding")
    })
})
