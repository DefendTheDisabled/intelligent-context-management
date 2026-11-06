/** CP065 reset + stored delivery: actual peer handlers, one composer, one shared compaction test. */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import { handleReset } from "../lib/commands/reset"
import { handleInitManagement } from "../lib/commands/init-management"
import { deepCloneConfig, defaultConfig } from "../lib/config"
import { createKernelStepFixture as createChatMessageTransformHandler } from "./kernel-step-fixture"
import { findLatestCompletedCompaction } from "../lib/state/compaction-timestamp"
import { checkResetFirstPresentation, reconcileResetInvoker } from "../lib/messages/reset-carrier"
import { appendNativeShellReset } from "../lib/host/v2/reset"
import {
    evaluateResetEligibility,
    resolveManagementCapabilities,
} from "../lib/state/reset-eligibility"
import { beginNoticePreparation } from "../lib/state/notice-delivery"
import { __resetLanesForTests } from "../lib/state/mutation-lane"
import type { NoticeStoreInput } from "../lib/request-context"
import { createTestSessionState } from "./ordinary-epoch-fixture"
import { withLegacyProtection } from "./legacy-protection-fixture"
import { reconcileInitControlRecord } from "../lib/state/init-control"

const SES = "ses_cp065_reset_delivery"
const CALL = "call_reset_delivery"
const NOT_PRESENTED =
    "ICM · Reset inactive. Initial delivery of its protocol could not be confirmed. Reset protection grants and any remaining staged operations were cleared; applied changes were retained."
const INVOKER_GONE =
    "ICM · Reset inactive. Its initiating call could not be confirmed in this branch. Reset protection grants and staged operations were cleared."
const AVAILABLE = "IN-SESSION RESET AVAILABLE."
const logger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    async saveContext() {},
    forSession() {
        return this
    },
}
const client: any = { session: { prompt: async () => {} } }
const user = (id = "u_current"): any => ({
    info: {
        id,
        role: "user",
        sessionID: SES,
        time: { created: 1 },
        agent: "test",
        model: { providerID: "anthropic", modelID: "claude-test" },
    },
    parts: [{ id: `${id}_text`, type: "text", text: "work" }],
})
const assistant = (id: string, parts: any[] = []): any => ({
    info: {
        id,
        role: "assistant",
        sessionID: SES,
        time: { created: 2 },
        finish: "tool-calls",
        tokens: { input: 599_900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts,
})
const resetPart = (output: string | null): any => ({
    id: "p_reset",
    type: "tool",
    tool: "bash",
    callID: CALL,
    state:
        output === null
            ? {
                  status: "error",
                  input: { command: "icm-cmd reset" },
                  error: "failed before after-hook",
              }
            : {
                  status: "completed",
                  input: { command: "icm-cmd reset" },
                  output,
                  title: "reset",
                  metadata: {},
              },
})
const storedNotice = (input: NoticeStoreInput): any => ({
    info: {
        id: `notice_${input.key}`,
        role: "user",
        sessionID: SES,
        time: { created: 3 },
        notice: { producer: input.producer, key: input.key, kind: input.kind },
    },
    parts: [
        {
            id: `notice_part_${input.key}`,
            type: "text",
            synthetic: true,
            text: `<notice producer="icm">\n${input.text}\n</notice>`,
        },
    ],
})

function setup() {
    const config: any = withLegacyProtection(deepCloneConfig(defaultConfig))
    config.compactionAuto = false
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.thresholds.managementPhase = 50
    config.contextAwareness.stepProtection = 0
    const state: any = createTestSessionState()
    state.sessionId = SES
    state.agentName = "test"
    state.lastUserMessageId = "u_current"
    state.contextAwareness.activated = true
    state.capacityManagementOccurred = true
    state.accumulationCounter = 200_000
    state.modelContextLimit = state.modelInputLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.lastTokenCount = 600_000
    const writes: NoticeStoreInput[] = []
    const handler = createChatMessageTransformHandler(
        client,
        new Map([[SES, state]]),
        logger,
        config,
    )
    const prepare = async (responseID: string, messages: any[]) => {
        // Explicit retained peer-policy/composer case. No native lifecycle, floor or first-sight
        // ordering is inferred from this sequence; those use the native joined fixtures.
        reconcileResetInvoker(state, logger, messages, undefined, "prompt")
        reconcileInitControlRecord(state, messages, logger)
        checkResetFirstPresentation(state, config, logger, messages, "prompt")
        const before = writes.length
        await handler(
            {
                sessionID: SES,
                responseID,
                notices: {
                    requestOnly: "refuse",
                    store: async (input: NoticeStoreInput) => {
                        writes.push(input)
                        return "stored"
                    },
                },
                purpose: "prompt",
            },
            { messages },
        )
        assert.ok(writes.length - before <= 1, "at most one store per preparation")
        assert.ok(
            messages.every(
                (message) =>
                    !message.info.id.startsWith("u1_") && !message.info.id.startsWith("u2_"),
            ),
            "no request-only carrier",
        )
        return writes.at(-1)!
    }
    return { state, config, writes, prepare }
}

async function start(state: any, config: any): Promise<string> {
    const result = await handleReset({
        client,
        state,
        config,
        logger,
        sessionId: SES,
        messages: [],
        invoker: { kind: "tool-call", messageId: "a_reset", partId: "p_reset", callId: CALL },
    })
    assert.equal(result.success, true, result.message)
    // The native shell's completed result for the fenced call (CP-ctx-074 C-33).
    const output: any = { tool: "shell", status: "completed", sessionID: SES, messageID: "a_reset", id: CALL,
        input: { command: "icm-cmd reset" }, result: { content: result.message, metadata: { truncated: false } } }
    assert.equal(appendNativeShellReset(output, (id) => (id === SES ? state : undefined), logger), true)
    assert.ok(
        output.result.content.includes("ICM · Reset protocol."),
        "real after-hook attached the method",
    )
    return output.result.content
}

describe("CP065 merged reset disclosures through the stored composer", () => {
    beforeEach(() => __resetLanesForTests())
    it("a below-capacity first-presentation failure stores disclosure plus the ordinary close, no E2/map/lifetime", async () => {
        const { state, config, writes, prepare } = setup()
        config.contextAwareness.thresholds.managementPhase = 95
        await start(state, config)
        const notice = await prepare("r_closed", [user(), assistant("a_reset", [resetPart(null)])])
        assert.equal(writes.length, 1)
        assert.ok(notice.text.includes(NOT_PRESENTED))
        assert.ok(
            notice.text.includes("WORK PHASE. Management phase closed — no management this cycle."),
        )
        assert.ok(!notice.text.includes("MANAGEMENT PHASE · cycle"))
        assert.ok(!notice.text.includes("<context-topology>"))
        assert.ok(!notice.text.includes(AVAILABLE))
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.noticeDelivery.management, null)
        assert.equal(state.resetActive, false)
    })
    it("one undo removes init-management, reset and their notice: the real row order stores WORK plus the disclosure", async () => {
        const { state, config, writes, prepare } = setup()
        config.contextAwareness.thresholds.managementPhase = 95
        const initPart: any = {
            id: "p_init",
            type: "tool",
            tool: "bash",
            callID: "call_init_delivery",
            state: {
                status: "completed",
                input: { command: "icm-cmd init-management" },
                output: "entered",
                title: "init",
                metadata: {},
            },
        }
        const initial = [user(), assistant("a_init", [initPart])]
        const result = await handleInitManagement({
            client,
            state,
            config,
            logger,
            sessionId: SES,
            messages: initial,
            invoker: {
                kind: "tool-call",
                messageId: "a_init",
                partId: "p_init",
                callId: "call_init_delivery",
            },
        })
        assert.equal(result.success, true, result.message)
        const method = await start(state, config)
        await prepare("r_retarg", [...initial, assistant("a_reset", [resetPart(method)])])
        assert.ok(state.initControlRecord, "real init record")
        assert.ok(
            state.resetCarrier && !state.resetCarrier.presentationPending,
            "real reset settled",
        )
        assert.ok(state.noticeDelivery.successfulKeys.management, "successful entry notice")
        const before = writes.length
        const notice = await prepare("r_both_undone", [
            user("u_after_undo"),
            assistant("a_reading"),
        ])
        assert.equal(writes.length, before + 1)
        assert.ok(notice.text.includes("ICM · WORK PHASE"))
        assert.ok(notice.text.includes(INVOKER_GONE))
        assert.ok(!notice.text.includes("MANAGEMENT PHASE · cycle"))
        assert.ok(!notice.text.includes("<context-topology>"))
        assert.ok(!notice.text.includes(AVAILABLE))
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.initControlRecord, null)
        assert.equal(state.resetActive, false)
        assert.equal(state.noticeDelivery.management, null)
    })
    for (const cause of ["protocol-not-presented", "invoker-gone"] as const) {
        it(`${cause}: exact peer disclosure stores once, no E.12 beside it, then the ordinary later trigger remains available`, async () => {
            const { state, config, writes, prepare } = setup()
            const method = await start(state, config)
            let history: any[]
            if (cause === "invoker-gone") {
                await prepare("r_settle", [user(), assistant("a_reset", [resetPart(method)])])
                assert.equal(
                    state.resetCarrier.presentationPending,
                    false,
                    "real first-presentation check settled",
                )
                history = [user("u_after_undo"), assistant("a_reading")]
            } else {
                history = [user(), assistant("a_reset", [resetPart(null)])]
            }
            const before = writes.length
            const notice = await prepare("r_ended", history)
            assert.equal(writes.length, before + 1)
            assert.deepEqual(
                { producer: notice.producer, key: notice.key, kind: notice.kind },
                { producer: "icm", key: "prep:r_ended", kind: "event" },
            )
            const expected = cause === "invoker-gone" ? INVOKER_GONE : NOT_PRESENTED
            assert.equal(notice.text.split(expected).length - 1, 1, "exact payload, once")
            assert.ok(!notice.text.includes(AVAILABLE))
            assert.equal(state.resetNoticeShown, false)
            assert.equal(state.resetEndThisPreparation, null, "per-preparation disclosure consumed")
            assert.equal(state.resetActive, false)
            assert.equal(state.allPromoted, false)
            assert.equal(
                state.contextAwareness.managementPhaseActive,
                true,
                "ordinary capacity still holds",
            )
            assert.equal(
                evaluateResetEligibility(
                    state,
                    config,
                    resolveManagementCapabilities(state, config),
                ).eligible,
                true,
                "later eligible trigger premise",
            )
            const later = await prepare("r_follow", [
                ...history,
                storedNotice(notice),
                assistant("r_ended"),
            ])
            assert.ok(
                later.text.includes(AVAILABLE),
                "suppressing E.12 did not consume the due edge",
            )
            assert.ok(!later.text.includes("ICM · Reset inactive."))
            assert.equal(state.resetNoticeShown, true, "set only after stored returned")
        })
    }
    for (const compaction of ["completed", "failed", "unfinished"] as const) {
        it(`${compaction}: the same completed-native-compaction predicate controls BOTH independent undo rows`, async () => {
            const { state, config, prepare } = setup()
            const method = await start(state, config)
            const initial = [user(), assistant("a_reset", [resetPart(method)])]
            // Pure shared-predicate/composer case, not Native first-presentation
            // ordering acceptance: invoke the actual retained checker explicitly.
            // Native ordering remains the Parent's separate reset-delivery gate.
            checkResetFirstPresentation(state, config, logger, initial)
            await prepare("r_initial", initial)
            assert.ok(
                state.noticeDelivery.successfulKeys.phase,
                "successful notice dependency exists",
            )
            assert.ok(state.resetCarrier && !state.resetCarrier.presentationPending)
            const phaseBefore = state.noticeDelivery.phaseLine
            const summary = assistant("a_summary", [
                { id: "summary_part", type: "text", text: "compacted history" },
            ])
            summary.info.summary = true
            summary.info.parentID = "u_compaction"
            summary.info.finish = compaction === "unfinished" ? undefined : "stop"
            if (compaction !== "unfinished") summary.info.time.completed = 4
            if (compaction === "failed")
                summary.info.error = { name: "UnknownError", message: "failed compaction" }
            const marker = user("u_compaction")
            marker.parts = [{ id: "compaction_marker", type: "compaction" }]
            const raw = [marker, summary, user("u_after_undo")]
            assert.equal(
                findLatestCompletedCompaction(raw) === null,
                compaction !== "completed",
                "central qualification premise",
            )
            state.requestContext.responseID = "r_narrowed"
            state.requestContext.purpose = "prompt"
            beginNoticePreparation(state, raw)
            const resetRow = reconcileResetInvoker(state, logger, raw, undefined, "prompt")
            if (compaction === "completed") {
                assert.equal(
                    state.noticeDelivery.phaseLine,
                    phaseBefore,
                    "notice row retains its cache",
                )
                assert.ok(state.noticeDelivery.successfulKeys.phase)
                assert.equal(resetRow, "no-evidence", "reset row declines deletion evidence")
                assert.equal(state.resetActive, true)
            } else {
                assert.equal(
                    state.noticeDelivery.phaseLine,
                    null,
                    "notice row confirms key removal",
                )
                assert.equal(resetRow, "ended", "reset row independently confirms invoker removal")
                assert.equal(state.resetEndThisPreparation.cause, "invoker-gone")
                assert.equal(state.resetActive, false)
            }
        })
    }
})
