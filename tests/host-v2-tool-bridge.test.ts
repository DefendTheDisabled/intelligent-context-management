import assert from "node:assert/strict"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import { CorePreInstallRefusal } from "../lib/host/v2/records/errors"
import { mapRows } from "../lib/host/v2/evidence"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import {
    establishExactAcceptedReading,
    establishExactOwningCurrency,
} from "./ordinary-epoch-fixture"
import type { ManageToolContext } from "../lib/tools/types"
import type { RecordCore, CoreCommit, CoreResult } from "../lib/host/v2/records/types"

import { v1PresenterOracle, v1PresenterOracleSkip } from "./v1-phase-oracle"
/** Real tool path; no SDK messages, sidecar save, model request or production enrollment. */
async function toolCase(keepOnly: boolean, readFailure = false) {
    const model = { providerID: "test", id: "model" }
    const args = {
        topic: "consolidate",
        content: {
            startId: "msg0000",
            endId: "msg0002",
            summary: "Consolidated findings and open questions. ".repeat(12),
        },
        preserve: [],
    }
    const tool = (id: string, name: string, input: object, running = false) => ({
        type: "tool",
        id,
        name,
        state: {
            status: running ? "running" : "completed",
            input,
            ...(running
                ? { metadata: {} }
                : { content: [{ type: "text", text: "body ".repeat(600) }] }),
        },
        time: { created: 2, ...(running ? {} : { completed: 3 }) },
    })
    const row = (seq: number, id: string, type: string, extra: object): StoredRow => ({
        seq,
        message: decodeRow({
            id,
            type,
            time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
            ...(type === "assistant" ? { agent: "build", model } : {}),
            ...extra,
        }),
    })
    const rows = [
        row(1, "msg_goal", "user", {
            text: "Goal g1",
            ...(keepOnly ? { metadata: { source: "goal", goalID: "g1" } } : {}),
        }),
        row(2, "msg_a1", "assistant", {
            content: [tool("call_read_1", "read", { path: "src/a.ts" })],
        }),
        row(3, "msg_a2", "assistant", {
            content: [{ type: "text", text: "Findings. ".repeat(100) }],
        }),
        row(4, "msg_instruction", "user", { text: "Please consolidate what we have." }),
        row(5, "msg_stage", "assistant", { content: [tool("call_COMPRESS", "compress", args)] }),
        row(6, "msg_execute", "assistant", {
            time: { created: 6 },
            content: [tool("call_EXECUTE", "execute-management", {}, true)],
            tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
    ]
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, labels: null })
    await core.drive.enroll(facts())
    const calls: { input: CoreCommit; result: CoreResult }[] = []
    const domain: RecordCore = {
        ...core.domain,
        commit: async (session, input) => {
            const result = await core.domain.commit(session, input)
            calls.push({ input, result })
            return result
        },
    }
    const logger = {
        info() {},
        debug() {},
        error() {},
        warn() {},
        forSession() {
            return logger
        },
    } as any
    const cfg = structuredClone(defaultConfig)
    cfg.manageNotification = "off"
    cfg.contextAwareness.stepProtection = 0
    cfg.stepProtection.enabled = false
    cfg.compactionAuto = false
    // This case pins carrier order and the v1 oracle's A1 equality, as it did before the bridge priced
    // applied calls. With placeholders on, the bridge also commits the staging call's applied-call record,
    // which the oracle below renders only if it is switched on as well. Placeholders: host-v2-kernel-effects.
    cfg.tools.settings.appliedCallPlaceholders = false
    const slot = createIcmV2SessionState() as RecordsSession,
        state = createSessionState()
    slot.policy = state
    state.sessionId = SESSION
    state.agentName = "build"
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 10000
    state.contextAwareness.usableCapacity = 20000
    state.modelContextLimit = state.modelInputLimit = 20000
    const identity = { providerId: "test", modelId: "model", apiModelId: "test-api" }
    await establishExactOwningCurrency(state, ["msg_stage", "msg_execute"], identity)
    const initial = await readPolicyView(domain, SESSION, slot, cfg, logger)
    establishExactAcceptedReading(
        state,
        initial.rawMessages.find((message) => message.info.id === "msg_execute")!,
        identity,
    )
    const bridge = recordsToolBridge(domain, () => slot, cfg, logger, {
        ...recordTestPolicy,
        revalue: async () => {
            throw new Error("unexpected normalization")
        },
    })
    let failRead = false
    const ctx: ManageToolContext = {
        client: {
            session: {
                messages: async () => {
                    throw new Error("SDK messages called")
                },
                prompt: async () => {},
            },
            tui: { showToast: async () => {} },
        } as any,
        getState: () => state,
        logger,
        config: cfg,
        workingDirectory: "",
        commitPolicyGraph: bridge.commitPolicyGraph,
        readPolicyView: async (session) => {
            if (failRead) throw new Error("reader unavailable")
            return bridge.readPolicyView(session)
        },
    }
    const toolCtx = (messageID: string, callID: string) =>
        ({
            sessionID: SESSION,
            messageID,
            callID,
            agent: "build",
            directory: "",
            worktree: "",
            abort: new AbortController().signal,
            metadata() {},
            ask: async () => {},
        }) as any
    const beforeStage = (await domain.view(SESSION, { presented: false })).revision
    await createCompressTool(ctx).execute(args, toolCtx("msg_stage", "call_COMPRESS"))
    assert.equal(calls.length, 0, "staging never writes K-8")
    assert.equal((await domain.view(SESSION, { presented: false })).revision, beforeStage)
    assert.equal(state.stagedOps.length, 1)
    const stagedBasis = slot.queueBasis
    assert.ok(stagedBasis, "first successful staging retains its own fresh read")
    assert.equal(stagedBasis.revision, beforeStage)
    failRead = readFailure
    let refusal: unknown
    try {
        await createExecuteTool(ctx).execute({}, toolCtx("msg_execute", "call_EXECUTE"))
    } catch (error) {
        refusal = error
    }
    return { core, state, calls, refusal, beforeStage, slot, stagedBasis, initial, cfg, logger }
}

test("C-7 keep-only kickoff anchors preserve the row and v1's before-anchor carrier order", { skip: v1PresenterOracleSkip() }, async () => {
    const goal = await toolCase(true)
    assert.equal(goal.refusal, undefined)
    assert.equal(goal.state.stagedOps.length, 0)
    assert.equal(goal.calls.length, 1)
    assert.equal(goal.calls[0].result.ok, true)
    assert.equal(
        goal.calls[0].input.records.find((record) => record.kind === "carrier")!.anchor,
        "msg_goal",
    )
    const shown = await goal.core.domain.bodies(SESSION, undefined, {
        presented: true,
        boundary: "latest",
    })
    const carrierIndex = shown.findIndex((message) => message.id.startsWith("ctx_"))
    assert.ok(
        carrierIndex >= 0 && carrierIndex < shown.findIndex((message) => message.id === "msg_goal"),
    )
    const root = v1PresenterOracle().replaceAll("\\", "/").replace(/\/?$/, "/lib/")
    const [oracle, factory] = await Promise.all([
        import(pathToFileURL(`${root}messages/apply-management.ts`).href),
        import(pathToFileURL(`${root}state/state.ts`).href),
    ])
    const state = factory.createSessionState(),
        messages = structuredClone(goal.initial.rawMessages)
    state.outputAuthority = structuredClone(goal.state.outputAuthority)
    goal.cfg.tools.settings.appliedCallPlaceholders = false
    oracle.applyManagement(state, goal.logger, goal.cfg, messages)
    const presented = await goal.core.domain.view(SESSION, { presented: true, boundary: "latest" })
    const actual = mapRows(SESSION, shown as any, presented.rows).messages
    const canonical = (items: typeof messages) =>
        items.map((message: any) => ({
            id: /^(ctx_|msg_icm_summary_)/.test(message.info.id) ? "summary" : message.info.id,
            parts: message.parts.flatMap((part: any) =>
                part.type === "text"
                    ? [{ type: "text", text: part.text }]
                    : part.type === "tool"
                      ? [{ type: "tool", tool: part.tool, callID: part.callID, state: part.state }]
                      : [],
            ),
        }))
    assert.deepEqual(
        canonical(actual),
        canonical(messages),
        "direct canonical A1 before-kept-goal equality",
    )
    assert.equal(
        goal.slot.queueBasis,
        null,
        "accepted execution releases the body-bearing queue basis",
    )
    const control = await toolCase(false)
    assert.equal(control.refusal, undefined)
    assert.equal(control.state.stagedOps.length, 0)
    assert.equal(control.calls.length, 1)
    assert.equal(control.calls[0].result.ok, true)
})

test("C-7 failed execute read is pre-install refusal, keeps queue and settles retry protection", async () => {
    const failed = await toolCase(false, true)
    assert.ok(failed.refusal instanceof CorePreInstallRefusal)
    assert.equal(failed.calls.length, 0)
    assert.equal(failed.state.stagedOps.length, 1)
    assert.equal(failed.state.turnHasUnresolvedManagementRetry, true)
    assert.equal(failed.slot.queueBasis, failed.stagedBasis)
})
