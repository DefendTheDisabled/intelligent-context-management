import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, observe, message, toolPart } from "./cp054-production-fixture.js"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { CLAUDE_MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
import { setContextCount } from "../lib/state/context-count.js"
import { createPruneTool } from "../lib/tools/prune.js"
import { formatTokenCount } from "../lib/ui/utils.js"

/**
 * Gate C re-audit 5 C5-S1 — the applied rows must report what APPLIED.
 *
 * `computeQueueApplication` built the prune and extract-distill `perOpSummaries` from the STAGED
 * plan (`op.plannedDelta`, `op.callIDs.length`, `op.originalTokens`) while the credit and the
 * installed counts came from `countedContributions`. A prune spanning a same-batch compress
 * therefore printed its covered target's contribution as though applied — re-audit 5 measured
 * `prune x1: ~704 -> ~0` where the helper counted 592 and only `tailZZ` survived — and a fully
 * subsumed prune printed its whole staged saving having applied nothing.
 *
 * This is the applied-versus-staged distinction that closed C3-S1 for compress, now closed for the
 * direct tools. The rows are DISPLAY: the only non-display consumers (`bind.ts` and
 * `buildDegradedRecords`) filter to compress rows and read `seq`/`blockId` only, so reporting the
 * counted contribution moves no arithmetic.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const BASE = 100_000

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
        count: BASE,
        usagePct: 10,
        provenance: "measured",
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    return f
}

/** A prunable output OUTSIDE the compress range, so it genuinely survives and must still apply. */
function addOutside(f: any) {
    const tail: any = message("tailmsg", 20, [
        {
            id: "p-tailZZ",
            type: "tool",
            callID: "tailZZ",
            tool: "read",
            state: {
                status: "completed",
                input: {},
                output: "RAW tailZZ ".repeat(200),
                title: "read",
                metadata: {},
                time: { start: 1, end: 2 },
            },
        },
    ])
    Object.assign(tail.info, {
        sessionID: f.state.sessionId,
        providerID: IDENTITY.providerId,
        modelID: IDENTITY.modelId,
        model: { providerID: IDENTITY.providerId, modelID: IDENTITY.modelId },
    })
    f.raw.push(tail)
    f.ready()
}

function resultText(res: unknown): string {
    if (typeof res === "string") return res
    const out = (res as { output?: unknown })?.output
    return typeof out === "string" ? out : JSON.stringify(res)
}

/** The `- prune x1: ~BEFORE -> ~AFTER` row, read back without depending on the separator glyphs. */
function pruneRow(text: string): { before: string; after: string } {
    const match = text.match(/prune[^:\n]*:\s*~([0-9.]+K?)[^~\n]*~([0-9.]+K?)/)
    assert.ok(match, `an applied prune row is present (in ${JSON.stringify(text).slice(0, 260)})`)
    return { before: match![1], after: match![2] }
}

describe("Gate C6 — C5-S1 applied rows report the counted contribution", () => {
    for (const exact of [true, false]) {
        it(`spanning prune reports only the surviving target, exact=${exact}`, async () => {
            const f = await fixture()
            addOutside(f)

            f.ready()
            await f.own("body-author")
            const staged: any = await createPruneTool(f.context).execute(
                { ids: [f.outputRef("bodyBB"), f.outputRef("tailZZ")] },
                f.callContext("body-author", "prune-call"),
            )
            assert.ok(!staged?.isError, "fixture: the spanning prune staged")
            const prune: any = f.state.stagedOps.find((o: any) => o.tool === "prune")
            assert.equal(prune.callIDs.length, 2, "fixture: one operation, two targets")

            const counted = prune.targetDeltas?.["tailZZ"]?.ordinary
            assert.ok(counted > 0, "fixture: the surviving target carries its own delta")
            assert.ok(
                prune.plannedDelta > counted,
                "fixture: the staged total genuinely exceeds the counted contribution",
            )
            // PREMISE: the two figures must be distinguishable once formatted, or this test
            // could pass on a build that still reports the staged plan.
            assert.notEqual(
                formatTokenCount(counted, false),
                formatTokenCount(prune.plannedDelta, false),
                "fixture: staged and counted render differently",
            )

            await f.compress()
            const row = pruneRow(resultText(await f.execute(exact)))

            assert.equal(
                row.before,
                formatTokenCount(counted, false),
                "the row reports the counted contribution, not the staged plan",
            )
            assert.notEqual(
                row.before,
                formatTokenCount(prune.plannedDelta, false),
                "and specifically not the covered target's contribution too",
            )
            assert.equal(row.after, "0", "a pruned body still goes to zero")

            // The surviving target really was pruned — the row describes real work.
            const outside = observe(f, f.raw).output("tailZZ")
            assert.ok(
                outside !== undefined && !outside.includes("RAW tailZZ"),
                "the surviving outside target is actually pruned",
            )
        })

        it(`fully subsumed prune reports nothing applied, exact=${exact}`, async () => {
            const f = await fixture()
            f.ready()
            await f.body("prune", "bodyBB")
            const prune: any = f.state.stagedOps.find((o: any) => o.tool === "prune")
            assert.ok(prune?.plannedDelta > 0, "fixture: the covered prune carries a real staged saving")

            // The default range removes P outright, so the prune is subsumed by parent removal.
            await f.compress()
            const compress: any = f.state.stagedOps.at(-1)
            assert.ok(
                compress.manageableMessageIds.includes("P"),
                "fixture: this form really removes the parent",
            )

            const row = pruneRow(resultText(await f.execute(exact)))
            assert.equal(row.before, "0", "a fully subsumed prune applied nothing and must say so")
            assert.equal(row.after, "0")
            assert.notEqual(
                row.before,
                formatTokenCount(prune.plannedDelta, false),
                "the staged saving must not be presented beneath 'operations applied'",
            )
        })
    }
})
