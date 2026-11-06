import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting.js"
import type {
    StagedCompressOperation,
    UnboundComposedQueuePlan,
    WithParts,
} from "../lib/state/types.js"
import { sumRemovedMessages } from "../lib/tools/compress.js"
import {
    buildOverflowReplacementNotice,
    projectOverflow,
} from "../lib/messages/overflow-protection.js"
import { cloneStateForValuation } from "../lib/tools/projection-queue-valuation.js"
import { prepareDegradedCommitCandidate, prepareStagedQueue, valueQueueApplication } from "../lib/state/staged-queue.js"
import { bindPreparedQueue, resolveRequestTailBoundary } from "../lib/state/bind.js"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation.js"
import { resolveQueueCurrencyIdentity } from "../lib/messages/overflow-protection.js"
import { capturePreApplyEvidence } from "../lib/state/reset-eligibility.js"
import { measureMessageTokensFor } from "../lib/tools/compress.js"
import { projectPostInstallState } from "../lib/tools/execute.js"
import { countBody } from "../lib/state/ordinary-accounting.js"
import { productionFixture } from "./cp054-production-fixture.js"

const IDENTITY = {
    providerId: "anthropic",
    modelId: "opus-alias",
    apiModelId: "claude-opus-5",
}
const ENTRY = { tool: "read", tier: "rerun-safe" as const, estimatedTokens: 50_000 }
const RAW_BODY = "large overflow-withheld result body ".repeat(4_000)
const TOOL_INPUT = { filePath: "large-fixture.txt", offset: 17, limit: 20_000 }
const BASE = 19_999

async function counters() {
    // M != L without coupling this regression to WASM internals, and the registered production
    // descriptor, both come from the shared injected-registry helper.
    return (await injectedModernRegistry()).registry
}

function toolPart(raw: WithParts[]) {
    const parent = raw.find((message) => message.info.id === "P")!
    const part = parent.parts.find((candidate: any) => candidate.callID === "bodyBB") as any
    assert.ok(part)
    return { parent, part }
}

async function stagedCase(registry: Awaited<ReturnType<typeof counters>>, withheld: boolean) {
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    const located = toolPart(f.raw)
    located.parent.parts = [located.part]
    located.part.state.input = TOOL_INPUT
    located.part.state.output = RAW_BODY
    if (withheld) {
        f.state.overflowWithheldCallIds.add("bodyBB")
        f.state.overflowWithheldOutputs.set("bodyBB", ENTRY)
    }
    // The measured basis includes the presented form, not a scalar unrelated to its reading.
    await f.freshReading(BASE)

    const presented = structuredClone(f.raw)
    if (withheld) {
        // COMPONENT oracle data, not a replacement request writer. The real stager below
        // resolves the declared withholding independently; this array prices the expected form.
        // Core acceptance/replay is covered by host-v2-floor and native-region-floor-fixture.
        toolPart(presented).part.state.output = buildOverflowReplacementNotice("bodyBB", ENTRY)
        assert.equal(located.part.state.output, RAW_BODY)
    }

    const expectedMessages = withheld ? presented : structuredClone(f.raw)
    const expectedOrdinary = sumRemovedMessages(
        f.state,
        new Set(["P"]),
        expectedMessages,
        new Set(),
        activeOrdinaryCounter(f.state),
    )
    const expectedLegacy = sumRemovedMessages(
        f.state,
        new Set(["P"]),
        expectedMessages,
        new Set(),
        f.state.ordinaryCounters.legacy,
    )
    const withoutInput = structuredClone(expectedMessages)
    delete toolPart(withoutInput).part.state.input
    assert.ok(
        expectedOrdinary >
            sumRemovedMessages(
                f.state,
                new Set(["P"]),
                withoutInput,
                new Set(),
                activeOrdinaryCounter(f.state),
            ),
        "withholding substitutes only the result body; tool input remains valued",
    )
    await f.compress([], "P", "P", false, "D2b presented-form summary")
    const op = f.state.stagedOps[0] as StagedCompressOperation
    assert.equal(op.liveRemoved, expectedOrdinary)
    // CP-ctx-058 L6b — SUPERSEDED OBSERVATION, duty preserved as a foil.
    //
    // `op.legacyTokens.removed === expectedLegacy` retired with §5.5 row 3: the op no longer
    // carries a second per-target valuation, and a comparison with one operand is no comparison.
    // The L figure remains COMPUTABLE, because the registry's Claude-2 counter is a sanctioned
    // survivor, so it is kept here as a confusable foil rather than deleted with the observation.
    // This guard is what still discriminates `liveRemoved` as priced by the SELECTED counter and
    // not the discarded one: a valuer reaching for `ordinaryCounters.legacy` would satisfy the
    // equality above and fail this line.
    assert.notEqual(expectedOrdinary, expectedLegacy, "ordinary M and legacy L stay discriminating")
    assert.equal(op.plannedDelta, expectedOrdinary - op.newSummaryTokens)

    const compiled = f.state.composedPlan
    assert.equal(compiled.valid, true)
    assert.equal((compiled as any).empty, false)
    const plan = (compiled as { plan: UnboundComposedQueuePlan }).plan
    assert.equal(plan.ordinaryEffects.finalSignedDelta, op.plannedDelta, "V1 selected path")
    // CP-ctx-058 L6b — RETIRED with `LegacyPathEffects` (§5.5 row 3). The plan's second arm
    // valued this same presented form in L; with one currency the ordinary assertion above is
    // the whole claim. The `"staged-placeholder"` representation these lines appeared to pin was
    // never this suite's duty — see the non-discrimination note in the case below, which names
    // the file that does carry it.
    return { f, op, expectedOrdinary }
}

describe("D2b overflow-withheld compress valuation", () => {
    for (const path of ["explicit", "overflow-preflight"] as const) {
        it(`${path} values the notice in M/L while the unwithheld control values raw`, async () => {
            const registry = await counters()
            const withheld = await stagedCase(registry, true)
            const control = await stagedCase(registry, false)
            assert.ok(control.expectedOrdinary > withheld.expectedOrdinary + 1_000)

            const expectedMDelta = withheld.expectedOrdinary - withheld.op.newSummaryTokens
            let subject = withheld.f.state
            if (path === "explicit") {
                await withheld.f.execute()
            } else {
                // ICM 3.x: v1's `applyQueueOnOverflowPreflight` was removed from this line. The
                // tier-zero arm runs the v2 floor's chain (`host/v2/floor.ts` `projectQueue`) on a
                // valuation clone through its projected install; the floor logs no "Queue
                // executed", so its applied arm is read off the valued effects instead.
                const f = withheld.f, local = cloneStateForValuation(f.state)
                const prepared = prepareStagedQueue(local, f.raw, f.logger, measureMessageTokensFor(local, new Set()))
                const commitBoundary = resolveRequestTailBoundary(f.raw)
                assert.ok(commitBoundary, "PREMISE: the request tail resolves")
                const valuation = { countSummaryTokens: (summary: string) => countBody(activeOrdinaryCounter(local), summary),
                    valueCertifiedSiblings: createCertifiedSiblingValuer(local, f.raw) }
                const bound = bindPreparedQueue({ state: local, messages: f.raw, prepared,
                    currency: resolveQueueCurrencyIdentity(local, f.config, f.raw), commitBoundary, ...valuation,
                    path: "overflow-preflight", logger: f.logger })
                const ready = prepareDegradedCommitCandidate(local, prepared, bound)
                const effects = valueQueueApplication(ready, bound, valuation, f.logger)
                subject = projectPostInstallState(local, ready, bound, Date.now(),
                    capturePreApplyEvidence(local, f.config.contextAwareness.thresholds.managementPhase, "overflow"),
                    f.config, f.raw, effects, () => {})
                assert.equal(subject.stagedOps.length, 0)
                assert.equal(effects.representation, "bound-real")
                assert.equal(effects.totalDelta, expectedMDelta)
            }

            // The "Queue executed" record is explicit execute's; the tier-zero arm asserted its
            // representation and amount on the valued effects above.
            const event = path === "explicit"
                ? withheld.f.events.findLast((entry) => entry.message === "Queue executed")
                : undefined
            if (path === "explicit") assert.ok(event)
            if (event) assert.equal(event.fields.ordinaryPath, "V1-selected")
            // CP-ctx-058 L5b §5.3 step 5 — SUPERSEDED EXPECTATION, named.
            //
            // This asserted the two paths report DIFFERENT representations, which was true while
            // autonomous preflight consumed the staged placeholder arm. Preflight now consumes the
            // bound-real arm exactly as explicit execute does, so a bound apply reports
            // `V3-bound-real` whichever path drove it, and the old expectation would pin the
            // defect §6 row 8 exists to close. The duty it served — that this field truthfully
            // names what was applied — is preserved and is why the value had to change.
            if (event) assert.equal(event.fields.legacyPath, "V3-bound-real")
            // ⚠ NON-DISCRIMINATING FOR REPRESENTATION, deliberately recorded so a later reader
            // does not mistake this suite for coverage of the placeholder/real distinction. These
            // expectations are computed from the STAGED placeholder summary, and they hold on both
            // paths only because this fixture's committed summary happens to be the same size —
            // `r - p` and `r - s` coincide here. The distinction is covered by
            // `tests/cp058-l5b-bound-real-preflight.test.ts`, which sets the two sizes apart on
            // purpose. This suite's own duty is the M/L notice valuation below, which is unaffected.
            if (event) assert.equal(event.fields.plannedTokens, expectedMDelta)
            // CP-ctx-058 L6b — `legacyPlannedTokens` retired (§5.5 row 3 diagnostics). Note that
            // `legacyPath` above is NOT retired: it is the V2/V3 representation discriminator the
            // field-test corpus analysis keys on, and it keeps its name.
            //
            // The `ordinaryCounterpart.current` block retired with §5.5 rows 1-2, and each of its
            // three assertions has a different disposition worth recording:
            //   - `ordinaryCount` was ALREADY REDUNDANT here — the surviving `lastTokenCount`
            //     assertion below names the same figure, so nothing is lost.
            //   - `legacyCount` retires with the second currency.
            //   - `source` named the WRITER, and has NO SUCCESSOR. Do not re-home it onto
            //     `representation`: that field names WHICH ARITHMETIC was applied, not who wrote
            //     the count, and both paths now legitimately report `V3-bound-real` because
            //     preflight consumes the bound-real arm. Pinning `"staged-placeholder"` for the
            //     preflight path would re-assert the latent proxy defect §6 row 8 closed.
            //     `contextCountBasis.origin` is not a substitute either — its vocabulary is
            //     provider-measured | ordinary-epoch | legacy-hold (v1's overflow-projection is not
            //     on 3.x, fu1 F5).
            assert.equal(subject.contextAwareness.lastTokenCount, BASE - expectedMDelta)
            assert.equal(
                subject.contextAwareness.postManagementBaseline?.baselineCount,
                BASE - expectedMDelta,
            )

            const projection = projectOverflow(
                subject,
                withheld.f.config,
                withheld.f.raw,
                new Set(),
            )
            assert.ok(projection)
            // CP-ctx-058 L6b — BASE RE-AIMED from L to M. §5.5 row 1 retires
            // `currentLegacyPathCount`, which denominated this projection base in the twin; every
            // base is now the one selected currency. The re-aim is DISCRIMINATING here rather
            // than cosmetic: the foil above pins `expectedOrdinary !== expectedLegacy`, so a base
            // still priced in the discarded currency fails this line.
            assert.equal(projection.components.baseTokens, BASE - expectedMDelta)
        })
    }
})
