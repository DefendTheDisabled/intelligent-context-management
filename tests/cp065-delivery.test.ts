import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    deepCloneConfig,
    defaultConfig,
    resolveEnrolledContextAwarenessPolicy,
} from "../lib/config"
import { createTestSessionState, TEST_ORDINARY_CURRENCY } from "./ordinary-epoch-fixture"
import { requestTailGolden } from "./cp065-delivery-golden"
import { insertManagementContext } from "../lib/messages/inject"
import {
    __resetStoredEveryStepWarningForTests,
    composeStoredNotice,
    storePreparedNotice,
} from "../lib/messages/stored-notices"
import {
    beginNoticePreparation,
    containsIcmNotice,
    observeNoticePresentation,
    recordRequestOnlyPresentation,
} from "../lib/state/notice-delivery"
import { computeReconciliation } from "../lib/messages/sync"
import { evaluateExitCondition } from "../lib/state/phase-transitions"
import { projectOverflow, applyOverflowProtection } from "../lib/messages/overflow-protection"
import { createChatMessageTransformHandler, applyContextUsageTransition } from "../lib/hooks"
import { assignMessageRefs, insertMessageIdContext } from "../lib/message-ids"
import { snapshotPersistedSessionState } from "../lib/state/persistence"
import { handlePromote } from "../lib/commands/promote"
import { buildManagementActiveView } from "../lib/messages/target-classification"
import {
    evaluateResetEligibility,
    resolveManagementCapabilities,
} from "../lib/state/reset-eligibility"

const warnings: string[] = []
const errors: string[] = []
const logger: any = {
    info() {},
    debug() {},
    warn(s: string) {
        warnings.push(s)
    },
    error(s: string) {
        errors.push(s)
    },
    forSession() {
        return this
    },
}
const user = (id = "u"): any => ({
    info: {
        id,
        role: "user",
        sessionID: "ses_delivery",
        agent: "test",
        model: { providerID: "unknown-provider", modelID: "unknown-model" },
        time: { created: 1 },
    },
    parts: [{ id: `p_${id}`, type: "text", text: "Work." }],
})
const assistant = (id: string, count = 40_000): any => ({
    info: {
        id,
        role: "assistant",
        sessionID: "ses_delivery",
        providerID: "unknown-provider",
        modelID: "unknown-model",
        time: { created: 2 },
        tokens: { input: count - 10, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [{ id: `p_${id}`, type: "text", text: "Result." }],
})
const noticeMessage = (key: string, text = "ICM · WORK PHASE"): any => ({
    info: { ...user(`n_${key}`).info, notice: { producer: "icm", key, kind: "event" } },
    parts: [
        {
            id: `np_${key}`,
            type: "text",
            synthetic: true,
            text: `<notice producer="icm">\n${text}\n</notice>`,
        },
    ],
})

function setup() {
    const config = deepCloneConfig(defaultConfig)
    config.snapshots = "off"
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.hardFloor.enabled = false
    const state = createTestSessionState()
    state.sessionId = "ses_delivery"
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
    state.requestContext = { responseID: "r_write", requestOnly: "refuse" }
    return { state, config }
}

function capture(
    state: any,
    config: any,
    messages: any[] = [user()],
    topology = "<context-topology>\ncomposition\n</context-topology>",
) {
    const result = insertManagementContext(
        state,
        config,
        logger,
        messages,
        undefined,
        false,
        undefined,
        topology,
    )
    state.managementAppliedSinceNotice = false
    state.managementPhaseActiveLastStep = state.contextAwareness.managementPhaseActive
    state.noticeDelivery.firstPreparation = false
    state.noticeDelivery.restartPhaseDue = false
    return result
}

describe("CP065 stored delivery — request-only preservation and writer semantics", () => {
    it("144 raw request-tail goldens match 6006481 across modes, real permissions, cadence and events", () => {
        assert.deepEqual(requestTailGolden(), {
            count: 144,
            digest: "99f4d1809796586730c2f8e2034715a96b26cd167adc597ffe43da68f71e18fb",
        })
        assert.deepEqual(
            requestTailGolden(undefined, "allow"),
            requestTailGolden(),
            "explicit allow is exactly the legacy path",
        )
    })
    it("combines every block in carrier order, unwrapped; uses prep:responseID and waits before recording shown", async () => {
        const { state, config } = setup()
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.phaseReason = "optimization-checkpoint"
        const messages = [user()]
        const plan = capture(state, config, messages)!
        assert.equal(messages.length, 1, "no U1/U2 under refuse")
        assert.ok(plan.text.startsWith("ICM · MANAGEMENT PHASE"))
        assert.ok(plan.text.indexOf("[context:") < plan.text.indexOf("<context-topology>"))
        assert.ok(plan.text.indexOf("<context-topology>") < plan.text.indexOf("<system-reminder>"))
        assert.ok(!plan.text.startsWith("<notice"), "host wraps, existing directive wrappers stay")
        assert.equal(plan.key, "prep:r_write")
        let settled = false
        let release!: (s: "stored") => void
        let input: any
        state.requestContext.store = async (value) => {
            input = value
            return new Promise((resolve) => {
                release = resolve
            })
        }
        const pending = storePreparedNotice(state, plan, logger).then(() => {
            settled = true
        })
        await Promise.resolve()
        assert.equal(settled, false)
        assert.equal(state.contextAwareness.managementPhaseShown, false)
        release("stored")
        await pending
        assert.equal(
            state.contextAwareness.managementPhaseShown,
            false,
            "below-capacity entry is not a capacity crossing",
        )
        assert.deepEqual(input, {
            producer: "icm",
            key: "prep:r_write",
            text: plan.text,
            kind: "event",
        })
        const extra = composeStoredNotice(
            state,
            ["phase", "figure", "map", "footer"],
            ["reset disclosure", "guard qualifier"],
            [],
        )!
        assert.equal(extra.text, "phase\nfigure\nmap\nfooter\nreset disclosure\nguard qualifier")
    })
    it("stored/existing alone commit shown records; refused, throw, and missing capabilities never append or retry", async () => {
        for (const result of [
            "stored",
            "existing",
            "refused",
            "throw",
            "no-writer",
            "no-response",
        ] as const) {
            const { state, config } = setup()
            state.contextAwareness.lastTokenCount = 168_000 * 0.96
            state.contextAwareness.lastUsagePct = 81
            let calls = 0
            state.requestContext.store = async () => {
                calls++
                if (result === "throw") throw new Error("storage fault")
                return result === "existing"
                    ? "existing"
                    : result === "refused"
                      ? "refused"
                      : "stored"
            }
            if (result === "no-writer") delete state.requestContext.store
            if (result === "no-response") delete state.requestContext.responseID
            const messages = [user()]
            const plan = capture(state, config, messages)!
            assert.equal(state.contextAwareness.criticalShown, false)
            await storePreparedNotice(state, plan, logger)
            assert.equal(
                state.contextAwareness.criticalShown,
                result === "stored" || result === "existing",
                result,
            )
            assert.equal(calls, result.startsWith("no-") ? 0 : 1, result)
            assert.equal(messages.length, 1, result)
            assert.equal(
                capture(state, config),
                undefined,
                "unchanged event not re-rendered after an error",
            )
        }
    })
    it("ordinary store errors cannot repeat close bookkeeping or lose pre-cleanup queue disclosure", async () => {
        const { state, config } = setup()
        state.contextAwareness.managementPhaseActive = true
        state.cooldownPending = true
        state.lastExitTier = 3
        state.phaseHadManagementTool = true
        state.stagedOps = [{ tool: "extract-distill", plannedDelta: 123 } as any]
        const plan = capture(state, config)!
        assert.match(plan.text, /1 queued operation\(s\) were discarded unexecuted/)
        assert.match(plan.text, /Discarded extract-distill text remains/)
        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.contextAwareness.managementCycleCount, 1)
        state.requestContext.store = async () => {
            throw new Error("ordinary storage error")
        }
        await storePreparedNotice(state, plan, logger)
        assert.equal(state.contextAwareness.managementCycleCount, 1)
        assert.equal(capture(state, config), undefined)
    })
    it("actual transform awaits one writer call and adds only declared derived tags, never U1/U2", async () => {
        const { state, config } = setup()
        const declared = new Set<string>()
        let release!: (s: "stored") => void
        let calls = 0
        let entered!: () => void
        const enteredWriter = new Promise<void>((resolve) => {
            entered = resolve
        })
        const handler = createChatMessageTransformHandler(
            {},
            new Map([[state.sessionId!, state]]),
            logger,
            config,
        )
        const output: any = { messages: [user()] }
        let finished = false
        const pending = handler(
            {
                sessionID: state.sessionId,
                responseID: "r_real",
                notices: {
                    requestOnly: "refuse",
                    store: () => {
                        calls++
                        entered()
                        return new Promise((resolve) => {
                            release = resolve
                        })
                    },
                },
                presentation: { declare: (ids: string[]) => ids.forEach((id) => declared.add(id)) },
                purpose: "prompt",
            },
            output,
        ).then(() => {
            finished = true
        })
        await Promise.race([
            enteredWriter,
            pending.then(() =>
                assert.fail("transform returned before a notice reached the writer"),
            ),
        ])
        assert.equal(finished, false)
        assert.equal(calls, 1)
        release("stored")
        await pending
        assert.equal(output.messages.length, 1)
        assert.ok(output.messages[0].parts.some((p: any) => p.text?.includes("<icm-id>")))
        assert.ok(
            output.messages[0].parts
                .filter((p: any) => p.text?.includes("<icm-id>"))
                .every((p: any) => declared.has(p.id)),
        )
        assert.ok([...declared].every((id) => !id.includes("icm-u1") && !id.includes("icm-u2")))
    })
    it("a repeated preparation key stores once; existing commits shown records without another state transition", async () => {
        const { state } = setup()
        const complete = new Set<string>()
        let newWrites = 0
        state.requestContext.store = async ({ producer, key }) => {
            const identity = `${producer}:${key}`
            if (complete.has(identity)) return "existing"
            complete.add(identity)
            newWrites++
            return "stored"
        }
        let shown = 0
        const plan = composeStoredNotice(state, ["same preparation"], [], [() => shown++])!
        assert.equal(await storePreparedNotice(state, plan, logger), "stored")
        assert.equal(await storePreparedNotice(state, plan, logger), "existing")
        assert.equal(newWrites, 1)
        assert.equal(
            shown,
            2,
            "shown records can be idempotent on existing; this is not a rerender",
        )
        assert.equal(state.contextAwareness.managementCycleCount, 0)
    })
    it("context-notice promotion names the stored notice; authored message wording remains unchanged", async () => {
        for (const context of [false, true]) {
            const { state, config } = setup()
            state.contextAwareness.managementPhaseActive = true
            const prior = context ? noticeMessage("context") : user("prior")
            if (context) prior.info.notice.kind = "context"
            const messages = [prior, user("current")]
            assignMessageRefs(state, messages)
            const result = await handlePromote({
                client: {},
                state,
                logger,
                config,
                args: ["msg0000"],
                sessionId: state.sessionId!,
                messages,
            } as any)
            assert.equal(result.success, true, result.message)
            assert.match(
                result.message,
                context ? /msg0000: stored notice/ : /msg0000: user-authored message/,
            )
        }
    })
})

describe("CP065 stored delivery — cadence and first sight", () => {
    it("entry and application publish map/figure; staging alone publishes neither; every-step warns once per process", () => {
        __resetStoredEveryStepWarningForTests()
        const start = warnings.length
        const { state, config } = setup()
        config.contextAwareness.statusInjection = "every-step"
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.phaseReason = "optimization-checkpoint"
        assert.match(capture(state, config)!.text, /<context-topology>/)
        state.managementPhaseEntryThisStep = false
        state.lastStepHadManagementTool = true
        state.managementStatusDueThisStep = true
        assert.equal(capture(state, config), undefined)
        state.managementAppliedSinceNotice = true
        const applied = capture(state, config)!.text
        assert.match(applied, /\[context:/)
        assert.match(applied, /<context-topology>/)
        assert.equal(capture(state, config), undefined)
        assert.equal(
            warnings.slice(start).filter((s) => s.includes("every-step is ignored")).length,
            1,
        )
    })
    it("one figure at turn starts and threshold crossings in either direction; stable preparation is silent", () => {
        const { state, config } = setup()
        config.contextAwareness.thresholds.advisory = 50
        state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            "test",
        )
        state.isNewTurnThisStep = true
        assert.match(capture(state, config)!.text, /\[context:/)
        state.isNewTurnThisStep = false
        assert.equal(capture(state, config), undefined)
        state.contextAwareness.lastTokenCount =
            (168_000 * config.contextAwareness.thresholds.advisory) / 100
        assert.match(capture(state, config)!.text, /\[context:/)
        assert.equal(capture(state, config), undefined)
        state.contextAwareness.lastTokenCount = 40_000
        assert.match(capture(state, config)!.text, /\[context:/)
    })
    it("restart corrects a stored ICM phase once, including inactive state; other producer, orphan and wrapper imitation do not trigger it", () => {
        for (const kind of ["icm", "sams", "orphan", "imitation"]) {
            const { state, config } = setup()
            state.contextAwareness.activated = false
            const marker = noticeMessage("old")
            if (kind === "sams") marker.info.notice.producer = "sams"
            if (kind === "orphan") marker.parts = []
            if (kind === "imitation") delete marker.info.notice
            const messages = [user(), marker]
            beginNoticePreparation(state, messages)
            const plan = capture(state, config, messages)
            assert.equal(plan?.text, kind === "icm" ? "ICM · WORK PHASE" : undefined, kind)
            beginNoticePreparation(state, messages)
            assert.equal(capture(state, config, messages), undefined)
        }
    })
    it("checkpoint first sight requires a complete matching FINAL marker; after sight compression does not stop its clock", async () => {
        const { state, config } = setup()
        state.assessmentCheckpointActive = true
        state.assessmentStepCounter = 1
        state.checkpointEpoch = 7
        const plan = capture(state, config)!
        assert.match(plan.text, /ASSESSMENT CHECKPOINT/)
        assert.equal(
            state.noticeDelivery.checkpoint,
            null,
            "A2: capture is not successful delivery",
        )
        state.requestContext.store = async () => "stored"
        await storePreparedNotice(state, plan, logger)
        assert.equal(capture(state, config), undefined, "counter 1 does not repeat its notice")
        state.requestContext.responseID = "r_first_sight"
        const complete = noticeMessage(plan.key!)
        const preceding = [user(), assistant("r_write"), complete]
        beginNoticePreparation(state, preceding)
        assert.equal(state.noticeDelivery.checkpointEvidence, false)
        const orphan = structuredClone(complete)
        orphan.parts = []
        observeNoticePresentation(state, [user(), orphan])
        assert.equal(state.noticeDelivery.checkpoint!.firstResponseID, null)
        observeNoticePresentation(state, [user(), noticeMessage("wrong-key")])
        assert.equal(state.noticeDelivery.checkpoint!.firstResponseID, null)
        observeNoticePresentation(state, preceding)
        assert.equal(state.noticeDelivery.checkpoint!.firstResponseID, "r_first_sight")
        assert.equal(
            state.noticeDelivery.checkpointEvidence,
            false,
            "preceding response cannot close at first sight",
        )
        state.requestContext.responseID = "r_after"
        beginNoticePreparation(state, [...preceding, assistant("r_first_sight")])
        assert.equal(state.noticeDelivery.checkpointEvidence, true)
        observeNoticePresentation(state, [user()])
        state.requestContext.responseID = "r_later"
        beginNoticePreparation(state, [...preceding, assistant("r_after")])
        assert.equal(
            state.noticeDelivery.checkpointEvidence,
            true,
            "every response after first sight counts even if the later view omits the notice",
        )
        assert.equal(
            containsIcmNotice([user(), { ...complete, info: user("imitation").info }], plan.key!),
            false,
        )
    })
    it("checkpoint step/turn closers wait for eligible generated responses; capacity supersedes an unseen checkpoint", async () => {
        const { state, config } = setup()
        state.assessmentCheckpointActive = true
        state.assessmentStepCounter = 1
        config.contextAwareness.assessmentStepLimit = 2
        const plan = capture(state, config)!
        state.requestContext.store = async () => "stored"
        await storePreparedNotice(state, plan, logger)
        const reconcile = (newTurn: boolean, count = 40_000) => {
            const outcome = computeReconciliation({
                state,
                config,
                policy: state.enrolledContextAwareness!,
                messages: [assistant("reading", count)],
                compressionOmittedMessageIds: new Set(),
                isNewTurn: newTurn,
                ordinaryCurrency: TEST_ORDINARY_CURRENCY,
            })
            assert.ok(outcome.readingUsable, "fixture must establish a usable provider reading")
            return outcome.transition
        }
        let result = reconcile(true)
        assert.equal(result.resultingPhaseState.assessmentCheckpointActive, true)
        assert.equal(result.resultingPhaseState.assessmentStepCounter, 1)
        state.noticeDelivery.checkpointEvidence = true
        result = reconcile(false)
        assert.equal(result.resultingPhaseState.assessmentCheckpointActive, false)
        state.noticeDelivery.checkpointEvidence = false
        result = reconcile(false, 168_000 * 0.95)
        assert.equal(result.resultingContextAwareness.managementPhaseActive, true)
        assert.equal(result.resultingPhaseState.assessmentCheckpointActive, false)
    })
    it("unseen management notice blocks terminal and sunset closure but not floor, capacity or explicit completion", () => {
        const base: any = {
            thresholdPct: 20,
            managementPhaseThreshold: 90,
            overManagementFloor: 0,
            turnBoundaryExit: true,
            turnBoundaryGeneration: 0,
            turnBoundaryVoluntary: true,
            managementActivityGeneration: 0,
            lastStepHadManagementTool: false,
            lastManagementSucceeded: false,
            stepsSinceManagement: 5,
            sunsetTurns: 6,
            cliManagementOccurred: false,
            executeCompleted: false,
            stagedOpsEmpty: true,
            noticeEvidence: false,
        }
        assert.equal(evaluateExitCondition(base).shouldExit, false)
        assert.equal(evaluateExitCondition(base).turnBoundaryConsumed, true)
        assert.equal(evaluateExitCondition(base).newStepsSinceManagement, 5)
        assert.equal(evaluateExitCondition({ ...base, noticeEvidence: true }).exitTier, 2)
        assert.equal(
            evaluateExitCondition({ ...base, turnBoundaryExit: false, noticeEvidence: true })
                .exitTier,
            3,
        )
        assert.equal(evaluateExitCondition({ ...base, overManagementFloor: 30 }).exitTier, 1)
        assert.equal(evaluateExitCondition({ ...base, executeCompleted: true }).exitTier, 0)
        const high = evaluateExitCondition({ ...base, thresholdPct: 95 })
        assert.equal(high.shouldExit, false)
        assert.equal(high.newStepsSinceManagement, 0)
        assert.equal(high.turnBoundaryConsumed, true)
    })
    it("refuse-born lifetimes retain first-sight qualification across an allow switch; ordinary allow newborns are unchanged", async () => {
        for (const management of [false, true]) {
            const { state, config } = setup()
            state.assessmentCheckpointActive = !management
            state.assessmentStepCounter = management ? 0 : 1
            state.contextAwareness.managementPhaseActive = management
            state.managementPhaseEntryThisStep = management
            const plan = capture(state, config)!
            state.requestContext.store = async () => "stored"
            await storePreparedNotice(state, plan, logger)
            state.managementPhaseEntryThisStep = false
            state.managementPhaseActiveLastStep = management
            const lifetime = management
                ? state.noticeDelivery.management
                : state.noticeDelivery.checkpoint
            assert.equal(lifetime?.requestOnly, false, "producer premise: stored-born lifetime")
            state.requestContext.requestOnly = "allow"
            state.requestContext.responseID = "r_allow_first"
            const raw = [user(), assistant("r_write"), noticeMessage(plan.key!)]
            beginNoticePreparation(state, raw)
            assert.equal(
                management
                    ? state.noticeDelivery.managementEvidence
                    : state.noticeDelivery.checkpointEvidence,
                false,
            )
            state.turnBoundaryExit = management
            state.turnBoundaryGeneration = state.managementActivityGeneration
            state.turnBoundaryVoluntary = true
            const reconcile = () => {
                const outcome = computeReconciliation({
                    state,
                    config,
                    policy: state.enrolledContextAwareness!,
                    messages: [assistant("reading")],
                    compressionOmittedMessageIds: new Set(),
                    isNewTurn: true,
                    ordinaryCurrency: TEST_ORDINARY_CURRENCY,
                })
                assert.ok(outcome.readingUsable)
                return outcome.transition
            }
            const beforeSight = reconcile()
            assert.equal(
                management
                    ? beforeSight.resultingContextAwareness.managementPhaseActive
                    : beforeSight.resultingPhaseState.assessmentCheckpointActive,
                true,
                "a new turn preceding first sight cannot close",
            )
            applyContextUsageTransition(state, beforeSight)
            observeNoticePresentation(state, raw)
            assert.equal(
                lifetime!.firstResponseID,
                "r_allow_first",
                "allow also observes an existing stored lifetime",
            )
            const rendered = [user()]
            insertManagementContext(state, config, logger, rendered)
            assert.equal(
                management ? state.noticeDelivery.management : state.noticeDelivery.checkpoint,
                lifetime,
                "request-only presentation must not overwrite the stored lifetime",
            )
            assert.ok(
                !rendered
                    .flatMap((message) => message.parts.map((part: any) => part.text ?? ""))
                    .join("\n")
                    .includes("ICM · ASSESSMENT CHECKPOINT."),
                "an already captured checkpoint event is not duplicated at counter 1",
            )
            state.requestContext.responseID = "r_allow_after"
            beginNoticePreparation(state, [...raw, assistant("r_allow_first")])
            assert.equal(
                management
                    ? state.noticeDelivery.managementEvidence
                    : state.noticeDelivery.checkpointEvidence,
                true,
            )
            state.turnBoundaryExit = management
            state.turnBoundaryGeneration = state.managementActivityGeneration
            const afterSight = reconcile()
            assert.equal(
                management
                    ? afterSight.resultingPhaseState.cooldownPending
                    : afterSight.resultingPhaseState.assessmentCheckpointActive,
                management,
                "the generated containing response now permits ordinary closure",
            )
        }
        const { state } = setup()
        state.requestContext.requestOnly = "allow"
        state.assessmentCheckpointActive = true
        state.assessmentStepCounter = 1
        recordRequestOnlyPresentation(state)
        beginNoticePreparation(state, [user(), assistant("older")])
        assert.equal(state.noticeDelivery.checkpoint?.requestOnly, true)
        assert.equal(
            state.noticeDelivery.checkpointEvidence,
            true,
            "ordinary allow-born episode keeps the existing clock",
        )
    })
    it("stored overflow wording is selected at both event branches, while withheld output remains immediate", () => {
        const { state, config } = setup()
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.phaseReason = "overflow"
        state.lastOverflowProjection = {
            projectedTokens: 100_000,
            triggerThreshold: 160_000,
            recoveryTarget: 150_000,
            effectiveBoundary: 168_000,
            withheldTokens: 0,
            withheldCount: 0,
            eligibleCount: 0,
            withholdingCapped: false,
            headroomAfter: 68_000,
            outcome: "full-success",
        }
        let text = capture(state, config)!.text
        assert.match(text, /opened an overflow management phase so you could/)
        assert.match(text, /All of this is as of that request/)
        state.managementPhaseEntryThisStep = false
        state.overflowEventThisStep = true
        text = capture(state, config)!.text
        assert.match(text, /current phase and headroom/)
    })
    it("future injection is zero only under refuse, while the tag allowance is retained", () => {
        const { state, config } = setup()
        const messages = [user(), assistant("a")]
        assignMessageRefs(state, messages)
        const stored = projectOverflow(state, config, messages, new Set())!
        assert.equal(stored.components.futureIcmInjection, 0)
        assert.ok(stored.components.messageIdTags > 0)
        state.requestContext.requestOnly = "allow"
        const allowed = projectOverflow(state, config, messages, new Set())!
        assert.ok(allowed.components.futureIcmInjection > 0)
        assert.equal(stored.components.messageIdTags, allowed.components.messageIdTags)
        assert.equal(allowed.projected - stored.projected, allowed.components.futureIcmInjection)
    })
    it("cadence, function-bearing request input and first-sight records are not persisted", () => {
        const { state } = setup()
        state.noticeDelivery.phaseLine = "process-local sentinel"
        state.requestContext.store = async () => "stored"
        state.managementAppliedSinceNotice = true
        const json = JSON.stringify(snapshotPersistedSessionState(state))
        assert.ok(!json.includes("noticeDelivery"))
        assert.ok(!json.includes("requestContext"))
        assert.ok(!json.includes("managementAppliedSinceNotice"))
        assert.ok(!json.includes("process-local sentinel"))
    })
    it("footer verdict changes publish once, and returning to ordinary clears a previously STORED footer", async () => {
        const { state, config } = setup()
        config.contextAwareness.stepProtection = 0
        config.tools.settings.protectedTools = []
        state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            "test",
        )
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.currentStep = 10
        state.requestContext.store = async () => "stored"
        const messages = [
            user(),
            {
                ...assistant("body"),
                parts: [
                    {
                        id: "bodypart",
                        type: "tool",
                        tool: "bash",
                        callID: "callfooter1",
                        state: { status: "completed", input: {}, output: "output" },
                    },
                ],
            },
        ]
        assignMessageRefs(state, messages)
        const initial = capture(state, config, messages)!
        assert.match(initial.text, /No tool outputs or Task callback regions/)
        await storePreparedNotice(state, initial, logger)
        state.managementPhaseEntryThisStep = false
        state.toolParameters.set("callfooter1", {
            tool: "bash",
            parameters: {},
            step: 0,
            tokenCount: 100,
        })
        state.toolIdList.push("callfooter1")
        const table = buildManagementActiveView(state, messages, ["callfooter1"])
        const cleared = insertManagementContext(
            state,
            config,
            logger,
            messages,
            undefined,
            false,
            table,
        )!
        assert.match(
            cleared.text,
            /Some tool outputs or Task callback regions currently eligible for extract-distill or prune are not queued\./,
        )
        await storePreparedNotice(state, cleared, logger)
        assert.equal(
            insertManagementContext(state, config, logger, messages, undefined, false, table),
            undefined,
        )
        state.stagedPrimaryTargets.add("callfooter1")
        const all = insertManagementContext(
            state,
            config,
            logger,
            messages,
            undefined,
            false,
            table,
        )!
        assert.match(all.text, /All tool outputs and Task callback regions/)
        assert.ok(
            !all.text.includes("[context:"),
            "staging coverage changes the footer, not figure/map",
        )
        assert.ok(!all.text.includes("<context-topology>"))
        assert.equal(
            insertManagementContext(state, config, logger, messages, undefined, false, table),
            undefined,
        )
    })
    it("reset availability is recorded as shown only on stored/existing, not on an ordinary writer error", async () => {
        for (const result of ["stored", "existing", "refused"] as const) {
            const { state, config } = setup()
            state.contextAwareness.managementPhaseActive = true
            state.managementPhaseEntryThisStep = true
            state.phaseReason = "capacity-threshold"
            state.capacityManagementOccurred = true
            state.accumulationCounter = 200_000
            assert.equal(
                evaluateResetEligibility(
                    state,
                    config,
                    resolveManagementCapabilities(state, config),
                ).eligible,
                true,
                "reset eligibility producer premise",
            )
            state.requestContext.store = async () => result
            const plan = capture(state, config)!
            assert.match(plan.text, /icm-cmd reset/)
            assert.equal(state.resetNoticeShown, false)
            await storePreparedNotice(state, plan, logger)
            assert.equal(state.resetNoticeShown, result !== "refused")
            state.managementPhaseEntryThisStep = false
            assert.equal(
                capture(state, config),
                undefined,
                "unchanged reset-availability event is not re-sent",
            )
        }
    })
})
