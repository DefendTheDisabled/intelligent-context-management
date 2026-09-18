/**
 * CP-ctx-058 L9-R / R6 - T9's ACTUAL-CARRIER HALF, measured against CP §5.7's fixed allowance.
 *
 * WHAT §5.7 ACTUALLY SAYS, and why this file exists. Under "Could not determine — carrier allowance
 * fitness" the CP records that SAMS `context-management:1282` holds "a representative-line concern
 * about the fixed 3,000-token future-injection allowance, NOT a real-builder proof", that CP-047
 * changes the carrier, and that "T9 uses the actual installed carrier and preserved non-text terms.
 * A failure blocks the affected release until bounded correction or explicit disposition." This
 * leaf makes such a failure DETECTABLE. It does not tune the allowance, and no threshold
 * compensation or injection redesign is attempted here - §5.7 forbids both.
 *
 * ⚠ THE METHOD, and why the difference is the right quantity. `futureIcmInjection` is one of the
 * seven summed terms of `ProjectionComponents`, and it is a CONSTANT. So projecting before and
 * after a real injection puts the same 3,000 on both sides, where it cancels: the difference is
 * exactly what the projection charges for the carrier - its content PLUS the structural terms
 * (per-message overhead, id tags) T9 names as preserved non-text terms. That is the carrier priced
 * in the projection's own currency rather than in a counter chosen by this test.
 *
 * MEASURED at the boundary case this leaf drives (figures recorded, not asserted, because the
 * carrier text is prompt-owned and a pinned total would fight the prompt-optimization CP):
 *
 *   arm                                        carrier chars   cost in projection currency
 *   management entry, capacity-threshold           1,430              1,453
 *   management entry, OVERFLOW directive           1,486              1,510   <- the larger
 *
 * Both fit the 3,000 allowance with roughly half of it to spare, and `growthDelta` carried the
 * whole cost in each arm (`idTagDelta` 0).
 *
 * ⚠ THE BOUND, STATED RATHER THAN ROUNDED UP. Two terms sat at their FLOOR in this measurement, so
 * this is a partial discharge of T9's actual-carrier half and is recorded as one:
 *   1. `<context-topology>` rendered as "unavailable (no current request to screen against)" - 87
 *      chars. That cause is a request-SCREENING disposition (`context-observation.ts:843`), not a
 *      fixture toggle, so a populated block needs a current request matching the accepted reading.
 *      A populated block exceeds 87 chars by an amount this leaf does not measure.
 *   2. No first-use basis notices were present.
 * The DOMINANT term - the directive - is at full size in both arms, which is what keeps the result
 * meaningful rather than vacuous. What remains unmeasured is named here instead of being absorbed
 * into a clean "fits".
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { insertManagementContext } from "../lib/messages/inject.js"
import { buildTopologyBlock } from "../lib/messages/topology-adapter.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { projectOverflow } from "../lib/messages/overflow-protection.js"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression.js"
import { productionFixture, observe } from "./cp054-production-fixture.js"

function measureCarrier(arm: (f: any) => void) {
    const f = productionFixture({})
    f.state.contextAwareness.activated = true
    f.state.contextAwareness.managementPhaseActive = true
    f.state.contextAwareness.managementCycleCount = 1
    f.state.managementPhaseEntryThisStep = true
    arm(f)
    f.ready()

    const compression = deriveCurrentCompressionSnapshot(f.state, f.raw)
    const activeTable = buildManagementActiveView(
        f.state,
        f.raw,
        compression.raw.orderedToolCallIds,
        undefined,
        compression,
    )
    // Supplying `callbacks` and `regionActive` MARKS THOSE CLASSES WALKED (topology-adapter §2.6):
    // an empty collection is a complete known zero, not an absence.
    const topologyBlock = buildTopologyBlock({
        state: f.state,
        presented: f.raw,
        raw: f.raw,
        activeTable,
        activeBlocks: compression.view.activeBlocks,
        callbacks: [],
        regionActive: new Map(),
        enabled: { prune: true, distill: true },
        protectedTools: f.config.tools.settings.protectedTools,
    } as any)

    const project = (msgs: any[]) =>
        projectOverflow(f.state, f.config, observe(f, msgs).model, new Set())

    const before = project(f.raw)
    assert.ok(before, "premise: the projection resolves before injection")
    const lenBefore = f.raw.length

    insertManagementContext(
        f.state,
        f.config,
        f.logger,
        f.raw,
        undefined,
        false,
        activeTable,
        topologyBlock,
    )

    const appended = f.raw.slice(lenBefore)
    let chars = 0
    for (const m of appended) {
        for (const p of (m.parts ?? []) as any[]) {
            if (typeof p.text === "string") chars += p.text.length
        }
    }
    const after = project(f.raw)
    assert.ok(after, "premise: the projection resolves after injection")
    return {
        allowance: before.components.futureIcmInjection as number,
        cost: after.projected - before.projected,
        chars,
        appended: appended.length,
        directiveSeen: appended.some((m: any) =>
            (m.parts ?? []).some(
                (p: any) => typeof p.text === "string" && p.text.includes("<system-reminder>"),
            ),
        ),
    }
}

describe("CP-ctx-058 L9-R - the real installed carrier against the future-injection allowance", () => {
    for (const [label, arm] of [
        ["capacity-threshold entry", (f: any) => (f.state.phaseReason = "capacity-threshold")],
        [
            "OVERFLOW-threshold entry",
            (f: any) => {
                f.state.phaseReason = "overflow"
                f.state.overflowEventThisStep = true
            },
        ],
    ] as const) {
        it(`${label}: the actual carrier fits the fixed future-injection allowance`, () => {
            const m = measureCarrier(arm)

            // PREMISES - without these the comparison is satisfied by a carrier that never built.
            assert.equal(m.allowance, 3_000, "premise: the allowance under test is §5.7's fixed 3,000")
            assert.ok(m.appended > 0, "PREMISE: the real builder actually appended a carrier")
            assert.ok(
                m.directiveSeen,
                "PREMISE: the carrier includes a real directive, so the DOMINANT term is at full size",
            )
            assert.ok(m.cost > 0, "PREMISE: the carrier costs something in the projection's currency")

            // THE GATE §5.7 asks to be detectable. Deliberately an inequality against the allowance
            // rather than a pinned total: the carrier text is prompt-owned, and pinning its exact
            // size here would turn every legitimate prompt edit into a failure in this file.
            assert.ok(
                m.cost < m.allowance,
                `the actual installed carrier (${m.cost} tokens, ${m.chars} chars) must fit the ` +
                    `${m.allowance}-token future-injection allowance`,
            )
        })
    }
})
