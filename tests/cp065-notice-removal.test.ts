import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    deepCloneConfig,
    defaultConfig,
    resolveEnrolledContextAwarenessPolicy,
} from "../lib/config"
import { createTestSessionState, TEST_ORDINARY_CURRENCY } from "./ordinary-epoch-fixture"
import { insertManagementContext } from "../lib/messages/inject"
import { storePreparedNotice } from "../lib/messages/stored-notices"
import {
    beginNoticePreparation,
    containsIcmNotice,
    observeNoticePresentation,
} from "../lib/state/notice-delivery"
import { computeReconciliation } from "../lib/messages/sync"
import { applyContextUsageTransition } from "../lib/hooks"
import { applyManagement } from "../lib/messages/apply-management"
import { findLatestCompletedCompaction } from "../lib/state/compaction-timestamp"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures"
import { snapshotPersistedSessionState } from "../lib/state/persistence"
import { reconcileInitControlRecord } from "../lib/state/init-control"
import {
    evaluateResetEligibility,
    resolveManagementCapabilities,
} from "../lib/state/reset-eligibility"
import type { SessionState } from "../lib/state/types"
import type { PluginConfig } from "../lib/config"

const logger: any = { info() {}, debug() {}, warn() {}, error() {} }
const user = (id = "u"): any => ({
    info: {
        id,
        role: "user",
        sessionID: "ses_removal",
        agent: "test",
        model: { providerID: "unknown-provider", modelID: "unknown-model" },
        time: { created: 1 },
    },
    parts: [{ id: `p_${id}`, type: "text", text: "Work." }],
})
const assistant = (id: string): any => ({
    info: {
        id,
        role: "assistant",
        sessionID: "ses_removal",
        providerID: "unknown-provider",
        modelID: "unknown-model",
        time: { created: 2 },
        tokens: { input: 39_990, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [{ id: `p_${id}`, type: "text", text: "Result." }],
})
const notice = (key: string, producer = "icm"): any => ({
    info: { ...user(`n_${key}`).info, notice: { producer, key, kind: "event" } },
    parts: [
        {
            id: `np_${key}`,
            type: "text",
            synthetic: true,
            text: `<notice producer="${producer}">\nICM notice\n</notice>`,
        },
    ],
})

function setup() {
    const config = deepCloneConfig(defaultConfig)
    config.snapshots = "off"
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.hardFloor.enabled = false
    const state = createTestSessionState()
    state.sessionId = "ses_removal"
    state.agentName = "test"
    state.resolvedMode = "optimize"
    state.modelContextLimit = 200_000
    state.contextAwareness.usableCapacity = 168_000
    state.contextAwareness.activated = true
    state.contextAwareness.lastTokenCount = 40_000
    state.contextAwareness.lastTokenCountProvenance = "measured"
    state.contextAwareness.lastUsagePct = 20
    state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
        config.contextAwareness,
        "test",
    )
    state.requestContext = {
        responseID: "r_write",
        requestOnly: "refuse",
        purpose: "prompt",
        store: async () => "stored",
    }
    return { state, config }
}

function capture(state: SessionState, config: PluginConfig, messages: any[] = [user()]) {
    const length = messages.length
    const plan = insertManagementContext(state, config, logger, messages)
    assert.equal(messages.length, length, "the refusing producer adds no carrier")
    state.managementPhaseActiveLastStep = state.contextAwareness.managementPhaseActive
    state.managementPhaseEntryThisStep = false
    state.isNewTurnThisStep = false
    state.noticeDelivery.firstPreparation = false
    state.noticeDelivery.restartPhaseDue = false
    return plan
}

function reconcile(state: SessionState, config: PluginConfig, messages: any[], newTurn = false) {
    const outcome = computeReconciliation({
        state,
        config,
        policy: state.enrolledContextAwareness!,
        messages,
        compressionOmittedMessageIds: new Set(),
        isNewTurn: newTurn,
        ordinaryCurrency: TEST_ORDINARY_CURRENCY,
    })
    assert.ok(outcome.readingUsable, "fixture must carry a usable provider reading")
    applyContextUsageTransition(state, outcome.transition)
    return outcome.transition
}

async function openManagement() {
    const fixture = setup()
    const { state, config } = fixture
    state.contextAwareness.managementPhaseActive = true
    state.managementPhaseEntryThisStep = true
    state.phaseReason = "optimization-checkpoint"
    const plan = capture(state, config)!
    assert.equal(
        Boolean(state.noticeDelivery.management),
        false,
        "capture alone does not open a notice-bound lifetime",
    )
    await storePreparedNotice(state, plan, logger)
    assert.equal(
        state.noticeDelivery.management?.key,
        plan.key,
        "successful-store producer premise",
    )
    return { ...fixture, plan }
}

describe("CP065 decision update — first sight and successful-store lifetimes", () => {
    for (const result of ["stored", "refused"] as const) {
        it(`${result}: a just-entered management phase rejects pre-notice terminal evidence; later failed-store clocks are ordinary`, async () => {
            const { state, config } = setup()
            state.contextAwareness.managementPhaseActive = true
            state.managementPhaseEntryThisStep = true
            state.managementPhaseActiveLastStep = false
            state.phaseReason = "optimization-checkpoint"
            state.stepsSinceManagement = config.contextAwareness.sunsetSteps - 1
            state.turnBoundaryExit = true
            state.turnBoundaryGeneration = state.managementActivityGeneration
            state.turnBoundaryVoluntary = true
            const raw = [user(), assistant("before_entry_notice")]
            beginNoticePreparation(state, raw)
            reconcile(state, config, raw)
            assert.equal(
                state.cooldownPending,
                false,
                "new-entry guard must reject a response that never saw entry",
            )
            assert.equal(
                state.turnBoundaryExit,
                false,
                "the pre-notice terminal candidate is consumed, not retained",
            )
            const plan = capture(state, config, raw)!
            state.requestContext.store = async () => result
            await storePreparedNotice(state, plan, logger)
            assert.equal(state.noticeDelivery.management !== null, result === "stored")
            state.requestContext.responseID = "r_after_entry"
            const after = [
                ...raw,
                assistant("r_write"),
                ...(result === "stored" ? [notice(plan.key!)] : []),
            ]
            beginNoticePreparation(state, after)
            reconcile(state, config, after)
            assert.equal(
                state.cooldownPending,
                result === "refused",
                "success waits for sight; failure resumes ordinary sunset",
            )
        })
    }
    for (const result of [
        "stored",
        "existing",
        "refused",
        "throw",
        "no-writer",
        "no-response",
    ] as const) {
        it(`${result}: only success binds a checkpoint; failures use the ordinary clock without retry`, async () => {
            const { state, config } = setup()
            config.contextAwareness.accumulationInterval.optimize = 10_000
            config.contextAwareness.assessmentStepLimit = 2
            state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
                config.contextAwareness,
                "test",
            )
            state.accumulationCounter = 10_000
            if (result === "no-response") delete state.requestContext.responseID
            let writes = 0
            state.requestContext.store = async () => {
                writes++
                if (result === "throw") throw new Error("ordinary storage error")
                return result === "existing"
                    ? "existing"
                    : result === "refused"
                      ? "refused"
                      : "stored"
            }
            if (result === "no-writer") delete state.requestContext.store
            const raw = [user(), assistant("before_write")]
            beginNoticePreparation(state, raw)
            reconcile(state, config, raw)
            assert.equal(state.assessmentCheckpointActive, true, "actual checkpoint event fires")
            assert.equal(
                state.assessmentStepCounter,
                1,
                "writing preparation cannot close its new window",
            )
            const plan = capture(state, config, raw)!
            assert.match(plan.text, /ASSESSMENT CHECKPOINT\./)
            assert.equal(state.noticeDelivery.checkpoint, null)
            await storePreparedNotice(state, plan, logger)
            const success = result === "stored" || result === "existing"
            assert.equal(state.noticeDelivery.checkpoint !== null, success)
            assert.equal(Object.keys(state.noticeDelivery.successfulKeys).length, success ? 2 : 0)
            state.requestContext.responseID = "r_after_write"
            const after = [...raw, assistant("r_write"), ...(success ? [notice(plan.key!)] : [])]
            beginNoticePreparation(state, after)
            reconcile(state, config, after)
            assert.equal(
                state.assessmentCheckpointActive,
                success,
                "only a successfully stored, still-unseen opener waits",
            )
            assert.equal(
                state.noticeDelivery.checkpointRestatement,
                false,
                "failed stores are never removal dependencies",
            )
            assert.equal(writes, result === "no-writer" || result === "no-response" ? 0 : 1)
            if (!success) {
                state.assessmentCompletePending = false
                assert.ok(
                    !capture(state, config, after)?.text.includes(
                        "ASSESSMENT CHECKPOINT. Metacognitive",
                    ),
                    "no retry/re-emission of the failed opener",
                )
            }
        })
    }

    it("a seen management-entry notice may be compressed away and the phase still sunsets", async () => {
        const { state, config, plan } = await openManagement()
        const marker = notice(plan.key!)
        const raw = [user(), assistant("r_write"), marker]
        state.requestContext.responseID = "r_first_sight"
        beginNoticePreparation(state, raw)
        assert.equal(state.noticeDelivery.managementEvidence, false)
        observeNoticePresentation(state, raw)
        assert.equal(state.noticeDelivery.management!.firstResponseID, "r_first_sight")
        const generated = [...raw, assistant("r_first_sight")]
        seedCurrentLegacyBlocks(
            state,
            [
                {
                    blockId: 1,
                    summary: "Managed notice content.",
                    anchorMessageId: marker.info.id,
                },
            ],
            [marker.info.id],
        )
        const final = structuredClone(generated)
        applyManagement(state, logger, config, final)
        assert.equal(
            containsIcmNotice(final, plan.key!),
            false,
            "actual compression removes it from the final view",
        )
        assert.equal(
            containsIcmNotice(generated, plan.key!),
            true,
            "compression never changes raw stored history",
        )
        observeNoticePresentation(state, final)
        state.requestContext.responseID = "r_later"
        beginNoticePreparation(state, generated)
        assert.equal(state.noticeDelivery.managementRestatement, false)
        assert.equal(state.noticeDelivery.managementEvidence, true)
        assert.equal(
            capture(state, config, final),
            undefined,
            "compression itself causes no restatement",
        )
        state.stepsSinceManagement = config.contextAwareness.sunsetSteps - 1
        reconcile(state, config, generated)
        assert.equal(state.cooldownPending, true)
        assert.equal(state.lastExitTier, 3, "sunset now counts every response after first sight")
    })
})

describe("CP065 decision update — confirmed notice deletion and bounded dependency keys", () => {
    it("undo before the checkpoint was first numbered restates and rebinds; only the replacement's first sight permits closure", async () => {
        const { state, config } = setup()
        config.contextAwareness.assessmentStepLimit = 2
        state.assessmentCheckpointActive = true
        state.assessmentStepCounter = 1
        state.checkpointEpoch = 7
        const old = capture(state, config)!
        await storePreparedNotice(state, old, logger)
        assert.equal(
            state.messageRefs.byRawId.has(notice(old.key!).info.id),
            false,
            "undo-before-P19 premise",
        )
        state.requestContext.responseID = "r_undo"
        state.isNewTurnThisStep = true
        const undone = [user("new_turn"), assistant("older")]
        beginNoticePreparation(state, undone)
        assert.equal(state.noticeDelivery.checkpointRestatement, true)
        assert.equal(state.noticeDelivery.checkpoint, null)
        assert.equal(state.noticeDelivery.phaseLine, null)
        reconcile(state, config, undone, true)
        assert.equal(
            state.assessmentCheckpointActive,
            true,
            "the undo-admission boundary did not see the replacement",
        )
        const replacement = capture(state, config, undone)!
        assert.match(replacement.text, /ICM · WORK PHASE · ASSESSMENT OPEN/)
        assert.equal(replacement.text.split("ASSESSMENT CHECKPOINT. Metacognitive").length - 1, 1)
        assert.equal(state.noticeDelivery.checkpoint, null)
        await storePreparedNotice(state, replacement, logger)
        assert.equal(state.noticeDelivery.checkpoint!.key, "prep:r_undo")
        assert.equal(state.noticeDelivery.checkpoint!.firstResponseID, null)
        assert.equal(state.noticeDelivery.successfulKeys.checkpoint!.key, replacement.key)
        state.requestContext.responseID = "r_replacement_sight"
        const presented = [...undone, assistant("r_undo"), notice(replacement.key!)]
        beginNoticePreparation(state, presented)
        reconcile(state, config, presented, true)
        assert.equal(state.assessmentCheckpointActive, true)
        observeNoticePresentation(state, presented)
        assert.equal(state.noticeDelivery.checkpoint!.firstResponseID, "r_replacement_sight")
        state.requestContext.responseID = "r_after_sight"
        const generated = [...presented, assistant("r_replacement_sight")]
        beginNoticePreparation(state, generated)
        reconcile(state, config, generated)
        assert.equal(state.assessmentCheckpointActive, false)
    })

    it("undo removes a seen management opener and its responses; old counted evidence is discarded and the opener is rebound", async () => {
        const { state, config, plan } = await openManagement()
        state.requestContext.responseID = "r_sight"
        const presented = [user(), assistant("r_write"), notice(plan.key!)]
        beginNoticePreparation(state, presented)
        observeNoticePresentation(state, presented)
        assert.equal(state.noticeDelivery.management!.firstResponseID, "r_sight")
        state.stepsSinceManagement = 5
        state.turnBoundaryExit = true
        state.turnBoundaryGeneration = state.managementActivityGeneration
        state.turnBoundaryVoluntary = true
        state.requestContext.responseID = "r_undo"
        const raw = [user("new_turn"), assistant("older")]
        beginNoticePreparation(state, raw)
        assert.equal(state.stepsSinceManagement, 0)
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.noticeDelivery.managementRestatement, true)
        reconcile(state, config, raw, true)
        assert.equal(state.cooldownPending, false)
        const replacement = capture(state, config, raw)!
        assert.match(replacement.text, /ICM · MANAGEMENT PHASE · cycle 1/)
        assert.match(replacement.text, /Management tools are licensed/)
        await storePreparedNotice(state, replacement, logger)
        assert.equal(state.noticeDelivery.management!.key, replacement.key)
        assert.equal(state.noticeDelivery.management!.firstResponseID, null)
        assert.equal(state.stepsSinceManagement, 0)
        assert.equal(state.noticeDelivery.successfulKeys.phase!.key, replacement.key)
        assert.equal(state.noticeDelivery.successfulKeys.footer!.key, replacement.key)
    })

    for (const opening of ["cli", "capacity"] as const) {
        it(`${opening}: an undone opener restates only the LIVE phase after real init-control reconciliation`, async () => {
            const { state, config } = await openManagement()
            if (opening === "cli") {
                state.initManagementUsedThisEpoch = true
                state.initControlRecord = {
                    invoker: {
                        kind: "tool-call",
                        messageId: "removed_bash_message",
                        partId: "removed_bash_part",
                        callId: "removed_init_call",
                    },
                    preCommandInitManagementUsedThisEpoch: false,
                    checkpointEpoch: state.checkpointEpoch,
                }
            } else {
                state.phaseReason = "capacity-threshold"
            }
            state.requestContext.responseID = "r_after_undo"
            const raw = [user("new_turn"), assistant("older")]
            beginNoticePreparation(state, raw)
            assert.equal(
                state.noticeDelivery.managementRestatement,
                true,
                "pre-accounting removal finds the lost opener",
            )
            assert.equal(
                reconcileInitControlRecord(state, raw, logger),
                opening === "cli" ? "restored-boundary-gone" : "absent",
            )
            reconcile(state, config, raw)
            state.managementPhaseEntryThisStep = false
            const restored = insertManagementContext(
                state,
                config,
                logger,
                raw,
                undefined,
                false,
                undefined,
                "CURRENT_TOPOLOGY",
            )!
            if (opening === "cli") {
                assert.match(restored.text, /ICM · WORK PHASE/)
                assert.ok(
                    !restored.text.includes("MANAGEMENT PHASE · cycle"),
                    "an orphaned CLI phase was actually closed",
                )
                assert.ok(!restored.text.includes("Management tools are licensed"))
                assert.ok(!restored.text.includes("CURRENT_TOPOLOGY"))
                assert.equal(state.initManagementUsedThisEpoch, false)
            } else {
                assert.match(restored.text, /ICM · MANAGEMENT PHASE · cycle 1/)
                assert.match(restored.text, /Management tools are licensed/)
                assert.ok(
                    restored.text.includes("CURRENT_TOPOLOGY"),
                    "a live opener's topology is restated with it",
                )
                assert.ok(
                    !restored.text.includes("[context:"),
                    "figure cadence remains ordinary, not forced by restatement",
                )
            }
        })
    }
    it("unchanged raw history and a same-response re-preparation are silent, including an existing key", async () => {
        const { state, config } = setup()
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.requestContext.store = async () => "existing"
        const plan = capture(state, config)!
        await storePreparedNotice(state, plan, logger)
        beginNoticePreparation(state, [user()])
        assert.equal(
            capture(state, config),
            undefined,
            "H2 does not add the store to that preparation's array",
        )
        state.requestContext.responseID = "r_next"
        const unchanged = [user(), assistant("r_write"), notice(plan.key!)]
        beginNoticePreparation(state, unchanged)
        observeNoticePresentation(state, unchanged)
        assert.equal(capture(state, config, unchanged), undefined)
        assert.equal(state.noticeDelivery.successfulKeys.phase!.key, plan.key)
    })

    it("a removed other-producer notice is ignored; a same-key other producer cannot mask deletion of ICM's notice", async () => {
        const { state, config, plan } = await openManagement()
        state.requestContext.responseID = "r_next"
        const icm = notice(plan.key!)
        const other = notice("other_event", "sams")
        const before = [user(), assistant("r_write"), icm, other]
        beginNoticePreparation(state, before)
        const after = before.filter((message) => message !== other)
        beginNoticePreparation(state, after)
        assert.equal(capture(state, config, after), undefined)
        state.requestContext.responseID = "r_confusable"
        beginNoticePreparation(state, [user(), assistant("older"), notice(plan.key!, "sams")])
        assert.equal(
            state.noticeDelivery.managementRestatement,
            true,
            "the producer is part of key identity",
        )
    })

    it("completed native compaction and compaction-purpose narrowed heads never confirm deletion; failed/unfinished summaries do not gain that exemption", async () => {
        for (const kind of ["completed", "purpose", "failed", "unfinished"] as const) {
            const { state, plan } = await openManagement()
            state.requestContext.responseID = "r_narrowed"
            const parent = user("compaction_parent")
            parent.parts = [{ id: "cp", type: "compaction", auto: false }]
            const summary = assistant("summary")
            Object.assign(summary.info, { parentID: parent.info.id, summary: true, finish: "stop" })
            if (kind === "failed") summary.info.error = { name: "MessageAbortedError" }
            if (kind === "unfinished") delete summary.info.finish
            const head = kind === "purpose" ? [user()] : [parent, summary]
            if (kind === "purpose") state.requestContext.purpose = "compaction"
            assert.equal(
                findLatestCompletedCompaction(head) !== null,
                kind === "completed",
                "same completed-compaction predicate as P19",
            )
            beginNoticePreparation(state, head)
            const skipped = kind === "completed" || kind === "purpose"
            assert.equal(state.noticeDelivery.managementRestatement, !skipped, kind)
            assert.equal(
                state.noticeDelivery.successfulKeys.management?.key,
                skipped ? plan.key : undefined,
                kind,
            )
        }
    })

    it("confirmed removal clears reset's shown record, not its authority, and the eligible trigger restates it once", async () => {
        const { state, config } = setup()
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.phaseReason = "capacity-threshold"
        state.capacityManagementOccurred = true
        state.accumulationCounter = 200_000
        const eligible = () =>
            evaluateResetEligibility(state, config, resolveManagementCapabilities(state, config))
                .eligible
        assert.equal(eligible(), true)
        const old = capture(state, config)!
        assert.match(old.text, /IN-SESSION RESET AVAILABLE/)
        await storePreparedNotice(state, old, logger)
        assert.equal(state.resetNoticeShown, true)
        assert.equal(state.noticeDelivery.successfulKeys.reset!.key, old.key)
        state.requestContext.responseID = "r_removed"
        assert.equal(
            beginNoticePreparation(state, [user(), assistant("older")]),
            true,
            "caller must persist the cleared presentation-only latch",
        )
        assert.equal(state.resetNoticeShown, false)
        assert.equal(eligible(), true, "notice removal changes no authority or apply evidence")
        const restated = capture(state, config)!
        assert.match(restated.text, /IN-SESSION RESET AVAILABLE/)
        await storePreparedNotice(state, restated, logger)
        assert.equal(state.resetNoticeShown, true)
        assert.equal(state.noticeDelivery.successfulKeys.reset!.key, restated.key)
        assert.equal(eligible(), true)
        assert.equal(capture(state, config), undefined)
    })

    it("a removed footer clearing line restates ordinary eligibility, not a stale all-queued footer", async () => {
        const { state, config } = setup()
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.currentStep = 10
        config.contextAwareness.stepProtection = 0
        config.tools.settings.protectedTools = []
        state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            "test",
        )
        const body: any = {
            ...assistant("body"),
            parts: [
                {
                    id: "bp",
                    type: "tool",
                    tool: "bash",
                    callID: "footer_body",
                    state: { status: "completed", input: {}, output: "body" },
                },
            ],
        }
        state.toolParameters.set("footer_body", {
            tool: "bash",
            parameters: {},
            step: 0,
            tokenCount: 100,
        })
        state.toolIdList.push("footer_body")
        state.stagedPrimaryTargets.add("footer_body")
        const raw = [user(), body]
        const queued = capture(state, config, raw)!
        assert.match(queued.text, /All tool outputs and Task callback regions/)
        await storePreparedNotice(state, queued, logger)
        state.requestContext.responseID = "r_clearing"
        state.stagedPrimaryTargets.clear()
        beginNoticePreparation(state, [...raw, notice(queued.key!)])
        const cleared = capture(state, config, raw)!
        assert.match(cleared.text, /Some tool outputs or Task callback regions/)
        await storePreparedNotice(state, cleared, logger)
        assert.equal(state.noticeDelivery.footerStored, false)
        state.requestContext.responseID = "r_undo_clear"
        beginNoticePreparation(state, [...raw, notice(queued.key!)])
        const restated = capture(state, config, raw)!
        assert.match(restated.text, /Some tool outputs or Task callback regions/)
        assert.ok(!restated.text.includes("All tool outputs and Task callback regions"))
    })

    it("successful dependencies are bounded latest slots, process-only, and a failed restatement creates no lifetime or retry obligation", async () => {
        const { state, config, plan } = await openManagement()
        for (let i = 0; i < 8; i++) {
            state.requestContext.responseID = `r_phase_${i}`
            state.noticeDelivery.phaseLine = null
            const next = capture(state, config)!
            await storePreparedNotice(state, next, logger)
            assert.equal(state.noticeDelivery.successfulKeys.phase!.key, next.key)
            assert.equal(
                Object.keys(state.noticeDelivery.successfulKeys).length,
                3,
                "no per-notice ledger",
            )
        }
        const json = JSON.stringify(snapshotPersistedSessionState(state))
        assert.ok(!json.includes("successfulKeys"))
        assert.ok(!json.includes("r_phase_7"))
        state.requestContext.responseID = "r_undo"
        beginNoticePreparation(state, [user(), assistant("older")])
        assert.equal(state.noticeDelivery.managementRestatement, true)
        const replacement = capture(state, config)!
        state.requestContext.store = async () => "refused"
        await storePreparedNotice(state, replacement, logger)
        assert.equal(state.noticeDelivery.management, null)
        assert.deepEqual(state.noticeDelivery.successfulKeys, {})
        state.requestContext.responseID = "r_after_error"
        beginNoticePreparation(state, [user(), assistant("r_undo")])
        assert.equal(
            state.noticeDelivery.managementEvidence,
            true,
            "A2 ordinary clock after an ordinary failed store",
        )
        assert.equal(capture(state, config), undefined, "the failed opener is not re-sent")
        assert.notEqual(replacement.key, plan.key)
    })
})
