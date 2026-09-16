import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting.js"
import { setContextCount } from "../lib/state/context-count.js"
import type {
    StagedCompressOperation,
    UnboundComposedQueuePlan,
    WithParts,
} from "../lib/state/types.js"
import { sumRemovedMessages } from "../lib/tools/compress.js"
import {
    applyOverflowProtection,
    buildOverflowReplacementNotice,
    projectOverflow,
} from "../lib/messages/overflow-protection.js"
import { applyQueueOnOverflowPreflight } from "../lib/hooks.js"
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
    setContextCount(f.state, {
        count: BASE,
        usagePct: 100,
        provenance: "measured",
        basis: { kind: "establish" },
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    if (withheld) {
        f.state.overflowWithheldCallIds.add("bodyBB")
        f.state.overflowWithheldOutputs.set("bodyBB", ENTRY)
    }

    const presented = structuredClone(f.raw)
    if (withheld) {
        // Exercise the real request-presentation reapply path. It must project from certified
        // unwithheld authority while leaving the host-raw fixture body untouched.
        const presentationConfig = structuredClone(f.config)
        presentationConfig.contextAwareness.overflowProtection.enabled = false
        applyOverflowProtection(f.state, f.logger, presentationConfig, presented, new Set())
        assert.equal(
            (toolPart(presented).part.state as any).output,
            buildOverflowReplacementNotice("bodyBB", ENTRY),
        )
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
    assert.ok(op.legacyTokens)
    assert.equal(op.liveRemoved, expectedOrdinary)
    assert.equal(op.legacyTokens.removed, expectedLegacy)
    assert.notEqual(expectedOrdinary, expectedLegacy, "ordinary M and legacy L stay discriminating")
    assert.equal(op.plannedDelta, expectedOrdinary - op.newSummaryTokens)

    const compiled = f.state.composedPlan
    assert.equal(compiled.valid, true)
    assert.equal((compiled as any).empty, false)
    const plan = (compiled as { plan: UnboundComposedQueuePlan }).plan
    assert.equal(plan.ordinaryEffects.finalSignedDelta, op.plannedDelta, "V1 selected path")
    assert.equal(plan.legacyPathEffects.representation, "staged-placeholder", "V2 representation")
    assert.equal(
        plan.legacyPathEffects.finalSignedDelta,
        expectedLegacy - op.legacyTokens!.summary,
        "V2 values the same presented form in L",
    )
    return { f, op, expectedOrdinary, expectedLegacy }
}

describe("D2b overflow-withheld compress valuation", () => {
    for (const path of ["explicit", "overflow-preflight"] as const) {
        it(`${path} values the notice in M/L while the unwithheld control values raw`, async () => {
            const registry = await counters()
            const withheld = await stagedCase(registry, true)
            const control = await stagedCase(registry, false)
            assert.ok(control.expectedOrdinary > withheld.expectedOrdinary + 1_000)
            assert.ok(control.expectedLegacy > withheld.expectedLegacy + 1_000)

            const expectedMDelta = withheld.expectedOrdinary - withheld.op.newSummaryTokens
            const expectedLDelta = withheld.expectedLegacy - withheld.op.legacyTokens!.summary
            if (path === "explicit") {
                await withheld.f.execute()
            } else {
                const applied = applyQueueOnOverflowPreflight(
                    withheld.f.state,
                    withheld.f.config,
                    withheld.f.logger,
                    withheld.f.raw,
                    new Set(),
                )
                assert.ok(applied)
            }

            const event = withheld.f.events.findLast((entry) => entry.message === "Queue executed")
            assert.ok(event)
            assert.equal(event.fields.ordinaryPath, "V1-selected")
            // CP-ctx-058 L5b §5.3 step 5 — SUPERSEDED EXPECTATION, named.
            //
            // This asserted the two paths report DIFFERENT representations, which was true while
            // autonomous preflight consumed the staged placeholder arm. Preflight now consumes the
            // bound-real arm exactly as explicit execute does, so a bound apply reports
            // `V3-bound-real` whichever path drove it, and the old expectation would pin the
            // defect §6 row 8 exists to close. The duty it served — that this field truthfully
            // names what was applied — is preserved and is why the value had to change.
            assert.equal(event.fields.legacyPath, "V3-bound-real")
            // ⚠ NON-DISCRIMINATING FOR REPRESENTATION, deliberately recorded so a later reader
            // does not mistake this suite for coverage of the placeholder/real distinction. These
            // expectations are computed from the STAGED placeholder summary, and they hold on both
            // paths only because this fixture's committed summary happens to be the same size —
            // `r - p` and `r - s` coincide here. The distinction is covered by
            // `tests/cp058-l5b-bound-real-preflight.test.ts`, which sets the two sizes apart on
            // purpose. This suite's own duty is the M/L notice valuation below, which is unaffected.
            assert.equal(event.fields.plannedTokens, expectedMDelta)
            assert.equal(event.fields.legacyPlannedTokens, expectedLDelta)

            const current = withheld.f.state.ordinaryCounterpart.current
            assert.equal(current?.source, path === "explicit" ? "explicit-v3" : "preflight-v2")
            assert.equal(current?.ordinaryCount, BASE - expectedMDelta)
            assert.equal(current?.legacyCount, BASE - expectedLDelta)
            assert.equal(withheld.f.state.contextAwareness.lastTokenCount, BASE - expectedMDelta)
            assert.equal(
                withheld.f.state.contextAwareness.postManagementBaseline?.baselineCount,
                path === "explicit" ? BASE - expectedMDelta : undefined,
            )

            const projection = projectOverflow(
                withheld.f.state,
                withheld.f.config,
                withheld.f.raw,
                new Set(),
            )
            assert.ok(projection)
            assert.equal(projection.components.baseTokens, BASE - expectedLDelta)
        })
    }
})
