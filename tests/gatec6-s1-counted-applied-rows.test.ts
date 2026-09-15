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

/**
 * The applied prune row, read back without depending on the separator glyphs.
 *
 * CP-ctx-060 BLOCK 27 removed the per-tool rows from the MODEL-facing execute result, which is
 * where this suite used to read them. The rows themselves are UNTOUCHED — `formatGroupedExecutionLines`
 * still produces them and the operator channel still ships them (`ui/notification.ts:14,:340`).
 * So the accounting property this suite exists for is fully intact; only its observation channel
 * moved, and `executeReadingAppliedRows` below follows it there. The alternative — asserting on
 * the new aggregate `Executed: N ops, ~B → ~A.` line — would have WEAKENED the test, because the
 * aggregate conflates the prune with the same-batch compress and could not isolate the counted
 * contribution this suite is named for.
 *
 * The pattern accepts either shape (`prune ×1: ~B → ~A` or `prune 1 (~B→~A)`); both interpolate
 * the same `perOpSummaries` fields.
 */
function pruneRow(text: string): { before: string; after: string } {
    const match = text.match(/prune[^:(\n]*[:(]\s*~([0-9.]+K?)[^~\n]*~([0-9.]+K?)/)
    assert.ok(match, `an applied prune row is present (in ${JSON.stringify(text).slice(0, 260)})`)
    return { before: match![1], after: match![2] }
}

/**
 * Drives the real execute path and returns the OPERATOR-channel text carrying the applied rows.
 * The fixture ships with `manageNotification: "off"`, so this enables it for the call. `minimal`
 * is chosen deliberately over `detailed`: the detailed arm truncates its toast body, which could
 * cut the very row under test.
 */
async function executeReadingAppliedRows(f: any, exact: boolean): Promise<string> {
    const calls: unknown[] = []
    f.config.manageNotification = "minimal"
    f.config.manageNotificationType = "toast"
    // Capture the RAW argument, coercing nothing. The guard below has to be able to see the
    // envelope's real shape, and a `String(...)`/`JSON.stringify` fallback would conceal exactly
    // the change it exists to catch: the serialized form still contains the applied row, so every
    // arithmetic assertion downstream would sail through against a WRONG envelope.
    f.context.client.tui.showToast = async (t: unknown) => void calls.push(t)

    await f.execute(exact)

    // ---- FIXTURE GUARD: the observation CONTRACT, asserted before any accounting runs ---------
    //
    // This suite reads its applied rows from the operator channel, because CP-ctx-060 BLOCK 27
    // removed them from the model-facing result. That makes `sendExecuteNotification`'s toast
    // envelope a PREMISE of every arithmetic assertion below. If the envelope changes, this must
    // fail as a FIXTURE error that names the shape — never as an accounting defect, and never
    // silently green. Each failure message carries the serialized form for diagnosis; that is the
    // only place serialization belongs.
    const seen = JSON.stringify(calls).slice(0, 400)
    assert.equal(
        calls.length,
        1,
        `FIXTURE GUARD: expected exactly ONE execute toast, saw ${calls.length}. Captured: ${seen}`,
    )

    const call = calls[0] as { body?: { message?: unknown } }
    assert.equal(
        typeof call?.body?.message,
        "string",
        "FIXTURE GUARD: the execute toast must carry { body: { message: string } } " +
            `(notification.ts:350-357). Envelope seen: ${seen}`,
    )

    const message = call.body!.message as string
    assert.match(
        message,
        /prune/,
        "FIXTURE GUARD: the captured toast carries no applied prune row, so the accounting " +
            `assertions below would be reading nothing. Message seen: ${JSON.stringify(message).slice(0, 300)}`,
    )
    return message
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
            const row = pruneRow(await executeReadingAppliedRows(f, exact))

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

            const row = pruneRow(await executeReadingAppliedRows(f, exact))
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
