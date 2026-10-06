import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, message, text, toolPart, cold } from "./cp054-production-fixture.js"
import { applyOverflowProtection, projectOverflow } from "../lib/messages/overflow-protection.js"
import { setContextCount } from "../lib/state/context-count.js"
import { buildOverflowProjectionTransaction } from "../lib/messages/overflow-currency.js"
import {
    buildPhaseIndicator,
    formatContextFigure,
    insertManagementContext,
} from "../lib/messages/inject.js"
import { handleContextStatus } from "../lib/commands/context-status.js"
import { handleInitManagement } from "../lib/commands/init-management.js"
import { buildQueuedProjectionLines } from "../lib/tools/queue-result.js"
import { createChatMessageTransformHandler, updateContextUsage } from "../lib/hooks.js"
import { formatTopologyTokens } from "../lib/messages/topology-surface.js"
import { resetSessionState } from "../lib/state/state.js"
import { resetOnCompaction } from "../lib/state/utils.js"

const replay = (r: number): any[] => [
    { id: "r-start", type: "step-start" },
    {
        id: "r-part",
        type: "reasoning",
        text: "",
        metadata: { openai: { reasoningEncryptedContent: "never-tokenize-this" } },
    },
    { id: "r-end", type: "step-finish", tokens: { reasoning: r } },
]
function write(f: ReturnType<typeof productionFixture>, count = 10_000) {
    setContextCount(f.state, {
        count,
        usagePct: Math.round((count / f.state.modelInputLimit!) * 100),
        provenance: "measured",
        basis: { kind: "establish" },
    })
}
function seedN(f: ReturnType<typeof productionFixture>, count: number, requiresPValuation = false) {
    ;(f.state as any).nextRequestEstimate = {
        count,
        currency: "test-projection",
        requiresPValuation,
        imageMediaTokens: 0,
    }
}
function expectedFigure(f: ReturnType<typeof productionFixture>, count: number) {
    const limit = f.state.modelInputLimit!
    return `ICM · [context: ~${formatTopologyTokens(count)}/${formatTopologyTokens(limit)} tokens (~${Math.round((count / limit) * 100)}%) | ~${formatTopologyTokens(Math.max(0, limit - count))} before model input limit, ICM-derived estimate]`
}

describe("CP-ctx-067 T13/T14/T17 — qualified current-context figure", () => {
    for (const exit of ["under-trigger", "image-only", "no-candidate", "withholding"] as const) {
        it(`T13: ${exit} retains the actual projection less its two allowances, after its own count write`, () => {
            const f = productionFixture()
            if (exit === "under-trigger") f.raw.push(message("growth", 10, replay(1200)))
            if (exit === "image-only" || exit === "no-candidate") {
                f.raw = f.raw.filter(
                    (m) =>
                        !m.parts.some((p) => p.type === "tool") || m.info.id === "execute-author",
                )
                f.raw.at(-1)!.parts = []
            }
            if (exit === "image-only")
                f.raw.push(
                    message(
                        "image",
                        10,
                        [
                            {
                                id: "image",
                                type: "file",
                                mime: "image/png",
                                url: "data:image/png;base64,SECRET",
                            },
                        ],
                        "user",
                    ),
                )
            if (exit === "no-candidate" || exit === "withholding") write(f, 30_000)
            if (exit === "withholding")
                f.raw.push(
                    message("large-output", 10, [
                        toolPart("largeAA", "read", "RECOVERABLE ".repeat(4000)),
                    ]),
                )
            const before = projectOverflow(f.state, f.config, f.raw, new Set())!
            const result = applyOverflowProtection(f.state, f.logger, f.config, f.raw, new Set())
            const estimate = (f.state as any).nextRequestEstimate
            assert.ok(estimate, "every non-null projection exit produces N")
            assert.equal(
                estimate.count,
                Math.max(
                    0,
                    result.projectedAfter -
                        before.components.futureIcmInjection -
                        before.components.messageIdTags,
                ),
            )
            assert.equal(estimate.imageMediaTokens, before.components.imageMediaTokens)
            assert.equal(typeof estimate.currency, "string")
            assert.equal(result.triggered, exit === "no-candidate" || exit === "withholding")
            if (exit === "withholding")
                assert.ok(result.withheldCount > 0, "the withholding branch was reached")
        })
    }
    it("T13: disabled, missing-boundary and missing-base projections retire an earlier N", () => {
        for (const why of ["disabled", "boundary", "base"] as const) {
            const f = productionFixture()
            seedN(f, 12_000)
            if (why === "disabled") f.config.contextAwareness.overflowProtection.enabled = false
            if (why === "boundary") f.state.modelContextLimit = f.state.modelInputLimit = undefined
            if (why === "base")
                setContextCount(f.state, {
                    count: null,
                    usagePct: null,
                    provenance: null,
                    basis: { kind: "clear" },
                })
            applyOverflowProtection(f.state, f.logger, f.config, f.raw, new Set())
            assert.equal((f.state as any).nextRequestEstimate, null)
        }
    })
    it("T13: every count write clears N without adopting it as lastTokenCount", () => {
        const f = productionFixture()
        for (const basis of [
            { kind: "establish" },
            { kind: "carry" },
            { kind: "clear" },
        ] as const) {
            seedN(f, 18_000)
            setContextCount(f.state, { count: 7000, usagePct: 35, provenance: "derived", basis })
            assert.equal((f.state as any).nextRequestEstimate, null)
            assert.equal(f.state.contextAwareness.lastTokenCount, 7000)
        }
    })
    it("T13: session replacement and compaction retire transcript-local projection and replay identity", () => {
        for (const reset of [resetSessionState, resetOnCompaction]) {
            const f = productionFixture()
            seedN(f, 18_000)
            f.state.replayedRequestModel = { providerID: "old", modelID: "old" }
            reset(f.state)
            assert.equal(f.state.nextRequestEstimate, null)
            assert.equal(f.state.replayedRequestModel, null)
        }
    })
    it("T13: a real saved-state restore with empty process stores reconstructs N from the current transcript", async () => {
        const f = productionFixture()
        await f.compress([f.outputRef("keepAA")])
        await f.execute()
        const restored = await cold(f)
        assert.equal(restored.state.ordinaryRequestObservations.size, 0)
        assert.equal(restored.state.firstReadingIdentityMemo, null)
        assert.equal((restored.state as any).nextRequestEstimate, null)
        restored.state.modelContextLimit = restored.state.modelInputLimit = 20_000
        restored.state.contextAwareness.usableCapacity = 20_000
        const messages = structuredClone(f.raw)
        messages.push(message("cold-growth", 10, replay(1500)))
        const before = projectOverflow(restored.state, f.config, messages, new Set())!
        const result = applyOverflowProtection(
            restored.state,
            f.logger,
            f.config,
            messages,
            new Set(),
        )
        assert.equal(
            (restored.state as any).nextRequestEstimate.count,
            result.projectedAfter -
                before.components.futureIcmInjection -
                before.components.messageIdTags,
        )
    })
    it("T14: status, context-status and init-management use the same derived used, percent and headroom", async () => {
        const f = productionFixture()
        write(f)
        seedN(f, 14_321)
        const expected = expectedFigure(f, 14_321)
        assert.equal(formatContextFigure(f.state, f.config), expected)
        assert.ok(
            handleContextStatus({ state: f.state, config: f.config }).message.startsWith(
                `${buildPhaseIndicator(f.state, f.config)}\n${expected}`,
            ),
        )
        const init = await handleInitManagement({
            state: f.state,
            config: f.config,
            logger: f.logger,
            client: f.context.client,
            sessionId: f.state.sessionId!,
            messages: f.raw,
        })
        assert.ok(init.message.endsWith(expected))
        assert.equal(
            f.state.contextAwareness.lastTokenCount,
            10_000,
            "N never becomes the projection base",
        )
    })
    it("T14: staging's currently uses N; projected-after is withheld only when P valuation is required", async () => {
        const f = productionFixture()
        write(f)
        await f.body("prune", "bodyBB")
        seedN(f, 14_321, true)
        const mixed = buildQueuedProjectionLines(f.state, f.config, f.raw).join("\n")
        assert.match(mixed, /currently: ~72%/i)
        assert.doesNotMatch(mixed, /Projected after execution|over-management floor/)
        seedN(f, 14_321, false)
        const same = buildQueuedProjectionLines(f.state, f.config, f.raw).join("\n")
        assert.match(same, /Projected after execution:.*currently ~72%/)
        ;(f.state as any).nextRequestEstimate = null
        assert.match(
            buildQueuedProjectionLines(f.state, f.config, f.raw).join("\n"),
            /currently ~50%/,
        )
    })
    it("T17: N and all seven actual components reach the logger as flat numeric fields", () => {
        const f = productionFixture()
        const before = projectOverflow(f.state, f.config, f.raw, new Set())!
        applyOverflowProtection(f.state, f.logger, f.config, f.raw, new Set())
        const log = f.events.find((e) => e.message === "Overflow projection")!.fields
        for (const [name, value] of Object.entries(before.components))
            assert.equal(log[name], value, name)
        assert.equal(
            log.nextRequestEstimate,
            before.projected -
                before.components.futureIcmInjection -
                before.components.messageIdTags,
        )
    })
    it("T13: N retains the current bound projection currency and its actual E/P gate", () => {
        for (const heldLegacy of [false, true]) {
            const f = productionFixture()
            const transaction = buildOverflowProjectionTransaction({
                identity: { providerId: "test", modelId: "test" },
                epoch: f.state.ordinaryCounterEpoch,
                ordinaryEpoch: f.state.ordinaryCounterEpoch,
                heldLegacy,
                base: 10_000,
                outgoing: {
                    providerId: "test",
                    modelId: "test",
                    apiModelId: "test-api",
                    inputLimit: 20_000,
                    contextLimit: 20_000,
                },
            })
            f.state.overflowBoundEffects.transaction = transaction
            applyOverflowProtection(f.state, f.logger, f.config, f.raw, new Set())
            assert.equal(
                (f.state as any).nextRequestEstimate.currency,
                transaction.currency.identity,
            )
            assert.equal(
                (f.state as any).nextRequestEstimate.requiresPValuation,
                transaction.requiresPValuation,
            )
        }
    })
    it("T13: an aborted transform clears the previous step's N before returning", async () => {
        const f = productionFixture()
        seedN(f, 14_000)
        f.state.persistedStateUnreadable = "blocked sidecar"
        f.state.persistedStateUnreadableShown = true
        await assert.rejects(
            createChatMessageTransformHandler(
                f.context.client,
                new Map([[f.state.sessionId!, f.state]]),
                f.logger,
                f.config,
            )({}, { messages: structuredClone(f.raw) }),
            /blocked sidecar/,
        )
        assert.equal((f.state as any).nextRequestEstimate, null)
    })
})

async function transformCase(
    kind: "late" | "open" | "overflow" | "disabled" | "image" | "frozen",
    options: { activated?: boolean; checkpoint?: boolean } = {},
) {
    const f = productionFixture()
    f.state.contextAwareness.managementPhaseActive = kind === "open"
    f.state.managementPhaseActiveLastStep = kind === "open"
    f.state.phaseReason = kind === "open" ? "optimization-checkpoint" : null
    f.state.contextAwareness.activated = options.activated ?? false
    f.state.modelContextLimit = f.state.modelInputLimit = 100_000
    f.state.contextAwareness.usableCapacity = 100_000
    f.state.assessmentCheckpointActive = options.checkpoint ?? true
    f.state.assessmentStepCounter = 2
    f.state.assessmentCompletePending = true
    f.state.initManagementUsedThisEpoch = true
    f.state.lastUserMessageId = "instruction"
    f.config.contextAwareness.mode = "optimize"
    f.config.contextAwareness.thresholds = {
        advisory: 0,
        managementPhase: kind === "disabled" ? 0 : 90,
        critical: 99,
    }
    f.config.contextAwareness.accumulationInterval.optimize = 500_000
    f.config.contextAwareness.hardFloor.enabled = false
    f.config.snapshots = "off"
    f.config.compactionReserved = 0
    ;(f.raw.at(-1)!.info as any).tokens.input = 79_999
    f.raw.push(
        message(
            "new-response",
            10,
            kind === "image"
                ? [
                      {
                          id: "image",
                          type: "file",
                          mime: "image/png",
                          url: "data:image/png;base64,SECRET",
                      },
                  ]
                : kind === "frozen"
                  ? [text("growth", "growth ".repeat(2000))]
                  : replay(kind === "overflow" ? 29_000 : 11_000),
        ),
    )
    for (const m of f.raw) (m.info as any).sessionID = f.state.sessionId
    if (kind === "frozen")
        (f.raw.find((m) => m.info.id === "instruction")!.info as any).model.modelID =
            "changed-model"
    const client: any = {
        ...f.context.client,
        config: {
            providers: async () => ({
                data: {
                    default: {},
                    providers: [
                        {
                            id: "test",
                            models: {
                                test: {
                                    id: "test",
                                    providerID: "test",
                                    api: { id: "test-api" },
                                    limit: { context: 100_000, input: 100_000, output: 1000 },
                                },
                                "changed-model": {
                                    id: "changed-model",
                                    providerID: "test",
                                    api: { id: "other-api" },
                                    limit: { context: 100_000, input: 100_000, output: 1000 },
                                },
                            },
                        },
                    ],
                },
            }),
        },
    }
    const output = { messages: structuredClone(f.raw) }
    await createChatMessageTransformHandler(
        client,
        new Map([[f.state.sessionId!, f.state]]),
        f.logger,
        f.config,
    )({}, output)
    return {
        ...f,
        output,
        rendered: output.messages
            .flatMap((m) => m.parts)
            .map((p: any) => p.text ?? "")
            .join("\n"),
    }
}

describe("CP-ctx-067 T15/T16 — entry and hold on N", () => {
    it("T15: late entry sets every explicit entry effect and builds the map, address map and directive that step", async () => {
        const f = await transformCase("late")
        assert.equal(f.state.contextAwareness.lastTokenCount, 80_000)
        assert.equal(f.state.contextAwareness.managementPhaseActive, true)
        assert.equal(f.state.contextAwareness.activated, true)
        assert.equal(f.state.managementPhaseEntryThisStep, true)
        assert.equal(f.state.phaseReason, "capacity-threshold")
        assert.equal(f.state.assessmentCheckpointActive, false)
        assert.equal(f.state.assessmentStepCounter, 0)
        assert.equal(f.state.assessmentCompletePending, false)
        assert.equal(f.state.accumulationCounter, 0)
        assert.equal(f.state.accumulationAnchor, 80_000)
        assert.equal(f.state.managementEntryTokenCount, 80_000)
        assert.equal(f.state.initManagementUsedThisEpoch, false)
        assert.ok(
            f.events.some(
                (e) =>
                    e.message === "Management cycle entered" &&
                    e.fields.source === "capacity-figure",
            ),
        )
        assert.ok(f.state.manageableIdMap.size > 0)
        assert.ok(f.state.observationSpine)
        assert.match(f.rendered, /<context-topology>\n/)
        assert.match(f.rendered, /MANAGEMENT PHASE.*— capacity/)
    })
    it("T15 review SHOULD-1: standard entry logs remain visible to the field census; companions follow their own conditions", async () => {
        for (const activated of [false, true])
            for (const checkpoint of [false, true]) {
                const f = await transformCase("late", { activated, checkpoint })
                const entries = f.events.filter((e) => e.message === "Management cycle entered")
                assert.equal(entries.length, 1)
                const fields = entries[0].fields
                assert.deepEqual(
                    Object.keys(fields).slice(0, 3),
                    ["thresholdPct", "cycleCount", "phaseReason"],
                    "strict cycles/timeline field readers require this prefix order",
                )
                assert.equal(fields.phaseReason, "capacity-threshold")
                assert.equal(fields.source, "capacity-figure")
                assert.equal(fields.cycleCount, f.state.contextAwareness.managementCycleCount)
                assert.equal(fields.figure, f.state.nextRequestEstimate!.count)
                assert.equal(fields.storedCount, 80_000)
                assert.equal(fields.thresholdPct, Math.round((fields.figure / 100_000) * 100))
                assert.ok(
                    fields.thresholdPct >= 90,
                    "the entry logs N's crossing, not the 80% stored reading",
                )
                assert.equal(
                    f.events.filter((e) => e.message === "ICM activated — capacity threshold event")
                        .length,
                    activated ? 0 : 1,
                )
                assert.equal(
                    f.events.filter(
                        (e) => e.message === "Assessment closed — capacity threshold override",
                    ).length,
                    checkpoint ? 1 : 0,
                )
                const census = /Management cycle entered \|.*phaseReason=([\w-]+)/
                const line =
                    `${entries[0].message} | ` +
                    Object.entries(fields)
                        .map(([key, value]) => `${key}=${value}`)
                        .join(" ")
                assert.equal(census.exec(line)?.[1], "capacity-threshold")
                assert.equal(
                    census.test(
                        line.replace("Management cycle entered", "Management phase entered"),
                    ),
                    false,
                    "old, confusable label is not a census entry",
                )
            }
    })
    for (const kind of ["open", "overflow", "disabled", "image", "frozen"] as const) {
        it(`T15: ${kind} does not create a late capacity entry`, async () => {
            const f = await transformCase(kind)
            if (kind === "open") {
                assert.equal(f.state.phaseReason, "optimization-checkpoint")
                assert.equal(f.state.managementPhaseEntryThisStep, false)
            } else if (kind === "overflow") assert.equal(f.state.phaseReason, "overflow")
            else assert.equal(f.state.contextAwareness.managementPhaseActive, false)
            if (kind === "image" || kind === "frozen") {
                const fields = f.events.find((e) => e.message === "Overflow projection")!.fields
                assert.ok(
                    fields.projected - 3000 - f.raw.length * 10 >= 90_000,
                    "the figure really crossed; a below-threshold negative proves no guard",
                )
            }
        })
    }
    it("T16: N vetoes a consumed execute exit, stays at sunset zero for six steps, then closes by remaining tiers", () => {
        const f = productionFixture()
        f.state.modelContextLimit = f.state.modelInputLimit = 100_000
        f.state.contextAwareness.usableCapacity = 100_000
        f.state.contextAwareness.activated = true
        f.state.phaseHadManagementTool = true
        f.state.executeCompletedPendingExit = true
        f.state.managementEntryTokenCount = 80_000
        f.config.contextAwareness.hardFloor.enabled = false
        ;(f.raw.at(-1)!.info as any).tokens.input = 79_999
        for (let i = 0; i < 6; i++) {
            updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
            seedN(f, 95_000)
            insertManagementContext(f.state, f.config, f.logger, structuredClone(f.raw))
            assert.equal(f.state.contextAwareness.managementPhaseActive, true)
            assert.equal(f.state.executeCompletedPendingExit, false)
            assert.equal(f.state.stepsSinceManagement, 0)
        }
        for (let i = 0; i < f.config.contextAwareness.sunsetSteps; i++) {
            updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
            seedN(f, 85_000)
            insertManagementContext(f.state, f.config, f.logger, structuredClone(f.raw))
            assert.equal(
                f.state.contextAwareness.managementPhaseActive,
                i < f.config.contextAwareness.sunsetSteps - 1,
            )
        }
    })
    it("T16: applied reset site (b) waits for low N; a newer staged tail still holds it", async () => {
        const f = productionFixture()
        f.state.contextAwareness.activated = true
        f.state.resetActive = true
        f.state.phaseHadManagementTool = true
        f.state.cooldownPending = true
        f.state.lastExitTier = 3
        seedN(f, 19_000)
        insertManagementContext(f.state, f.config, f.logger, structuredClone(f.raw))
        assert.equal(f.state.resetActive, true)
        assert.equal(f.state.resetCount, 0)
        await f.body("prune", "bodyBB")
        const tail = [...f.state.stagedOps]
        f.state.cooldownPending = true
        f.state.lastExitTier = 3
        seedN(f, 15_000)
        insertManagementContext(f.state, f.config, f.logger, structuredClone(f.raw))
        assert.equal(f.state.resetActive, true)
        assert.deepEqual(f.state.stagedOps, tail)
        f.state.stagedOps = []
        f.state.cooldownPending = true
        f.state.lastExitTier = 3
        insertManagementContext(f.state, f.config, f.logger, structuredClone(f.raw))
        assert.equal(f.state.resetActive, false)
        assert.equal(f.state.resetCount, 1)
    })
})
