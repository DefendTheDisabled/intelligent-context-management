import assert from "node:assert/strict"
import { test } from "node:test"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { createSessionState } from "../lib/state/state"
import { deepCloneConfig, defaultConfig, ensureEnrolledContextAwarenessPolicy } from "../lib/config"
import { computeReconciliation, reconcilePhaseOnFigure } from "../lib/messages/sync"
import { TEST_ORDINARY_CURRENCY, establishTestOrdinaryEpoch } from "./ordinary-epoch-fixture"

const canonical = process.env.ICM_V1_PHASE_ORACLE

test(
    "M2b phase extraction: complete transitions equal pinned v1 across modes, delivery, boundaries and first sight",
    {
        skip:
            !canonical &&
            "External oracle: set ICM_V1_PHASE_ORACLE to an untouched v1 checkout at code 92e6c4f",
    },
    async () => {
        assert.ok(canonical)
        // Opt-in cross-check only, not a runtime dependency of the v2 package. Refuse
        // a changed transitive ICM source graph, not only a changed entry module.
        const clean = execFileSync("git", ["diff", "92e6c4f", "--", "lib"], {
            cwd: canonical,
            encoding: "utf8",
        })
        assert.equal(clean, "", "external v1 source graph differs from the pinned oracle")
        // The authority is the external pinned source, not a duplicate moved inside this tree.
        const blob = execFileSync("git", ["rev-parse", "92e6c4f:lib/messages/sync.ts"], {
            cwd: canonical,
            encoding: "utf8",
        }).trim()
        const actual = execFileSync("git", ["hash-object", "lib/messages/sync.ts"], {
            cwd: canonical,
            encoding: "utf8",
        }).trim()
        assert.equal(actual, blob, "external v1 phase oracle is not the pinned source")
        const v1 = await import(pathToFileURL(`${canonical}/lib/messages/sync.ts`).href)
        let cases = 0
        for (const mode of ["optimize", "cyclic", "compact", "auto"] as const)
            for (const delivery of ["allow", "refuse"] as const)
                for (const status of ["work", "checkpoint", "management"] as const)
                    for (const count of [0, 899_999, 900_000, 940_000])
                        for (const signal of [
                            "none",
                            "turn",
                            "execute",
                            "sunset",
                            "promote",
                            "freeze",
                        ])
                            for (const sight of ["none", "unseen", "seen"] as const) {
                                const config = deepCloneConfig(defaultConfig)
                                config.contextAwareness.mode = mode
                                config.contextAwareness.accumulationInterval = {
                                    cyclic: 1000,
                                    optimize: 1000,
                                    compact: 1000,
                                }
                                config.contextAwareness.thresholds = {
                                    advisory: 70,
                                    managementPhase: 90,
                                    critical: 94,
                                }
                                const state = createSessionState()
                                establishTestOrdinaryEpoch(state)
                                state.agentName = "test-agent"
                                state.modelContextLimit = 1_000_000
                                state.contextAwareness.usableCapacity = 1_000_000
                                state.contextAwareness.lastTokenCount = count
                                state.contextAwareness.activated = true
                                state.resolvedMode = mode
                                state.accumulationCounter = 1000
                                state.accumulationAnchor = count
                                state.requestContext = {
                                    requestOnly: delivery,
                                    responseID: "msg_current",
                                }
                                state.assessmentCheckpointActive = status === "checkpoint"
                                state.assessmentStepCounter = 2
                                state.contextAwareness.managementPhaseActive =
                                    status === "management"
                                state.managementPhaseActiveLastStep = status === "management"
                                state.stepsSinceManagement = signal === "sunset" ? 5 : 0
                                state.executeCompletedPendingExit = signal === "execute"
                                state.turnBoundaryExit = signal === "turn"
                                state.turnBoundaryGeneration = state.managementActivityGeneration
                                state.turnBoundaryVoluntary = true
                                state.cliManagementOccurredLastStep = signal === "promote"
                                state.contextAwareness.advisoryShown = true
                                state.contextAwareness.managementPhaseShown = true
                                state.contextAwareness.criticalShown = true
                                if (sight !== "none") {
                                    const lifetime = {
                                        key: "prep:msg_prior",
                                        firstResponseID: sight === "seen" ? "msg_seen" : null,
                                        requestOnly: false,
                                        epoch: state.checkpointEpoch,
                                    }
                                    if (status === "checkpoint")
                                        state.noticeDelivery.checkpoint = lifetime
                                    if (status === "management")
                                        state.noticeDelivery.management = lifetime
                                }
                                state.noticeDelivery.checkpointEvidence = sight !== "unseen"
                                state.noticeDelivery.managementEvidence = sight !== "unseen"
                                const policy = ensureEnrolledContextAwarenessPolicy(
                                    state,
                                    config.contextAwareness,
                                    () => {},
                                )!
                                const messages: any[] = [
                                    {
                                        info: {
                                            id: "msg_reading",
                                            role: "assistant",
                                            tokens: {
                                                input: count,
                                                output: 1,
                                                reasoning: 0,
                                                cache: { read: 0, write: 0 },
                                            },
                                        },
                                        parts: [],
                                    },
                                ]
                                // Keep the reading total exactly equal to the installed count, even at zero.
                                messages[0].info.tokens.input--
                                const input = {
                                    state,
                                    config,
                                    policy,
                                    messages,
                                    compressionOmittedMessageIds: new Set<string>(),
                                    isNewTurn: signal === "turn",
                                    ordinaryCurrency: {
                                        ...TEST_ORDINARY_CURRENCY,
                                        requestMismatch: signal === "freeze",
                                    },
                                }
                                const expected = v1.computeReconciliation(input)
                                assert.equal(expected.readingUsable, true)
                                const actual = computeReconciliation(input)
                                assert.ok(actual.readingUsable, "v2 reading availability still equals pinned v1")
                                // The process-only zeroing source fact is additive, not a changed v1
                                // transition. Compare EVERY original field, and check the new fact
                                // independently from pinned v1's epoch decision (these cases do not resume).
                                const { resetsAccumulation, ...diagnostics } = actual.diagnostics
                                assert.deepEqual(
                                    { ...actual, diagnostics },
                                    expected,
                                    `whole transition ${mode}/${delivery}/${status}/${count}/${signal}/${sight}`,
                                )
                                assert.equal(resetsAccumulation,
                                    expected.transition.ordinary.epochRelation === "transition" ||
                                    expected.transition.ordinary.epochRelation === "unestablished")
                                const phase = reconcilePhaseOnFigure({
                                    state,
                                    config,
                                    policy,
                                    contextLimit: 1_000_000,
                                    count,
                                    usable: 1_000_000,
                                    thresholdPct: Math.round(count / 10_000),
                                    rawThresholdPct: Math.round(count / 10_000),
                                    isNewTurn: signal === "turn",
                                    freezeOrdinaryDecisions: signal === "freeze",
                                    resetsAccumulation: false,
                                    accumulation: {
                                        counter: 1000,
                                        anchor: count,
                                        needsDerive: false,
                                    },
                                })
                                assert.equal(
                                    phase.nextCheckpointActive,
                                    expected.transition.resultingPhaseState
                                        .assessmentCheckpointActive,
                                )
                                assert.equal(
                                    phase.nextManagementPhaseActive,
                                    expected.transition.resultingContextAwareness
                                        .managementPhaseActive,
                                )
                                assert.equal(
                                    phase.nextCounter,
                                    expected.transition.resultingAccumulation.counter,
                                )
                                cases++
                            }
        assert.equal(cases, 1728)
    },
)
