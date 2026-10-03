/**
 * CP-ctx-068 R4 - return the `init-management` opportunity a restart cut short (§6 T16-T18, T20).
 *
 * The old process runs the real `handleInitManagement`, which saves its candidate (latch true,
 * the init-control record, `managementPhaseActive: true`) BEFORE it opens the phase. A restart is
 * a restore of that sidecar into a FRESH `createSessionState()` with empty in-process stores; the
 * one live-state case (T18, mutation-lane recovery) says so.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { saveSessionState, snapshotPersistedSessionState } from "../lib/state/persistence.js"
import { handleInitManagement } from "../lib/commands/init-management.js"
import { reconcileInitControlRecord } from "../lib/state/init-control.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import {
    asEnrolled, assistantMessage, liveState, makeLogger, newSessionId, promptClient, saveAndRestore, toolPart,
    userMessage,
} from "./cp068-fixture.js"
import type { SessionState, WithParts } from "../lib/state/types.js"

const REPAIRED = "Init latch restored - the phase it opened did not survive the restart"
const USED = /the management opportunity for this interval has been used/

function fullConfig(): any {
    const c: any = deepCloneConfig(defaultConfig)
    c.manageNotification = "off"
    c.compactionAuto = false
    c.contextAwareness.disabledAgents = []
    return c
}

function bashCall(callID: string, created: number) {
    return { id: `p-${callID}`, type: "tool", callID, tool: "bash",
        state: { status: "running", input: { command: "icm-cmd init-management" }, time: { start: created } } }
}

/** A transcript whose newest assistant message is running `icm-cmd init-management`. */
function transcript(sid: string, callID = "bash-init") {
    const u1 = userMessage(sid, "u1", 100)
    const a1 = assistantMessage(sid, "a1", 110, { tokens: 100_003, tools: [toolPart("c-a1")] })
    const u2 = userMessage(sid, "u2", 200)
    const a2 = assistantMessage(sid, "a2", 210, { tools: [bashCall(callID, 211)], tokens: null, finish: null,
        stepFinish: false })
    return [u1, a1, u2, a2]
}

const invoker = (callId = "bash-init", messageId = "a2") =>
    ({ kind: "tool-call" as const, messageId, partId: `p-${callId}`, callId })

/** The old process: an activated session at epoch 3 runs `init-management` (phase opens). */
async function oldProcess(tag: string, options: { withInvoker?: boolean } = {}) {
    const sid = newSessionId(tag)
    const logger = makeLogger()
    const raw = transcript(sid)
    const state = liveState(sid)
    state.contextAwareness.activated = true
    state.checkpointEpoch = 3
    const result = await handleInitManagement({ client: promptClient(() => raw), state, config: fullConfig(), logger,
        sessionId: sid, messages: raw, ...(options.withInvoker === false ? {} : { invoker: invoker() }) })
    assert.equal(result.success, true, result.message)
    assert.equal(state.contextAwareness.managementPhaseActive, true, "premise: the phase opened")
    assert.equal(state.initManagementUsedThisEpoch, true, "premise: the latch is spent")
    return { sid, logger, raw, state }
}

/** The restart: restore the sidecar as it stands into a fresh state. */
async function restartFrom(sid: string, logger: any, raw: WithParts[]): Promise<SessionState> {
    const fresh = createSessionState()
    fresh.sessionId = sid
    assert.ok(await restoreFromPersistence(fresh, sid, logger, raw), "premise: a saved state was restored")
    assert.equal(fresh.persistedStateUnreadable, null)
    return asEnrolled(fresh)
}

const repairs = (logger: any) => logger.events.filter((e: any) => e.message === REPAIRED)
/** Read the record afresh: a prior strict `assert.equal(..., null)` narrows the field to `never`. */
const recordOf = (state: SessionState) => state.initControlRecord as SessionState["initControlRecord"]

async function initAgain(state: SessionState, logger: any, raw: WithParts[], callId = "bash-again") {
    const next = [...raw, userMessage(state.sessionId!, "u3", 300),
        assistantMessage(state.sessionId!, "a3", 310, { tools: [bashCall(callId, 311)], tokens: null, finish: null,
            stepFinish: false })]
    return handleInitManagement({ client: promptClient(() => next), state, config: fullConfig(), logger,
        sessionId: state.sessionId!, messages: next, invoker: invoker(callId, "a3") })
}

describe("CP-ctx-068 R4 - the init latch across a restart (T16, T17)", () => {
    it("T16: latch true, current-epoch record, diagnostic phase true -> init-management accepted; record cleared", async () => {
        const old = await oldProcess("t16")
        const fresh = await restartFrom(old.sid, old.logger, old.raw)
        assert.equal(fresh.contextAwareness.managementPhaseActive, false, "the phase itself is not restored")
        assert.equal(fresh.initManagementUsedThisEpoch, false, "the latch the lost phase consumed is returned")
        assert.equal(fresh.initControlRecord, null, "the record is cleared")
        assert.equal(fresh.persistPending, true)
        assert.equal(fresh.persistPendingReason, "init-control-restart-repair")
        const logged = repairs(old.logger)
        assert.equal(logged.length, 1)
        assert.equal(logged[0].fields.invokerCallId, "bash-init")
        assert.equal(logged[0].fields.restoredLatch, false)

        const again = await initAgain(fresh, old.logger, old.raw)
        assert.equal(again.success, true, again.message)
        assert.equal(fresh.contextAwareness.managementPhaseActive, true)
        assert.equal(recordOf(fresh)?.invoker.callId, "bash-again", "the new command records its own")
    })

    it("T16: once flushed, the repair is durable - a later restart takes today's path", async () => {
        const old = await oldProcess("t16f")
        const fresh = await restartFrom(old.sid, old.logger, old.raw)
        const snapshot = snapshotPersistedSessionState(fresh) as any
        assert.equal(snapshot.session.initManagementUsedThisEpoch, false)
        assert.equal(snapshot.session.initControlRecord, undefined)
        assert.equal(snapshot.session.contextAwareness.managementPhaseActive, false)
        const again = await saveAndRestore(fresh, old.logger, old.raw)
        assert.equal(again.initManagementUsedThisEpoch, false)
        assert.equal(repairs(old.logger).length, 1, "no second repair: nothing left to repair")
    })

    it("T16: a restart before the repair is flushed repairs again from the same sidecar", async () => {
        const old = await oldProcess("t16r")
        await restartFrom(old.sid, old.logger, old.raw)
        const second = await restartFrom(old.sid, old.logger, old.raw)
        assert.equal(second.initManagementUsedThisEpoch, false)
        assert.equal(repairs(old.logger).length, 2)
    })

    it("T17 control: the diagnostic phase was false at the last save -> refused", async () => {
        const old = await oldProcess("t17")
        exitManagementPhase(old.state) // a normal close, then the coalesced flush
        assert.equal(await saveSessionState(old.state, old.logger, old.raw), true)
        const fresh = await restartFrom(old.sid, old.logger, old.raw)
        assert.equal(repairs(old.logger).length, 0)
        assert.equal(fresh.initManagementUsedThisEpoch, true, "the latch stays spent")
        assert.equal(fresh.initControlRecord?.invoker.callId, "bash-init", "the record is kept")
        const again = await initAgain(fresh, old.logger, old.raw)
        assert.equal(again.success, false)
        assert.match(again.message, USED)
    })

    it("T17 control: a prior-epoch record, and no record at all, take today's path", async () => {
        const stale = await oldProcess("t17e")
        stale.state.checkpointEpoch = 4 // the record names epoch 3
        assert.equal(await saveSessionState(stale.state, stale.logger, stale.raw), true)
        const staleFresh = await restartFrom(stale.sid, stale.logger, stale.raw)
        assert.equal(staleFresh.initManagementUsedThisEpoch, true, "prior-epoch record: latch stays")
        assert.equal(repairs(stale.logger).length, 0)

        const bare = await oldProcess("t17n", { withInvoker: false })
        const bareFresh = await restartFrom(bare.sid, bare.logger, bare.raw)
        assert.equal(bareFresh.initControlRecord, null, "premise: no record was saved")
        assert.equal(bareFresh.initManagementUsedThisEpoch, true, "no record: latch stays")
        assert.equal(repairs(bare.logger).length, 0)
    })
})

describe("CP-ctx-068 R4 - live recovery (T18)", () => {
    it("T18 control: mutation-lane recovery with the phase active and the invoker removed -> QF-4 closes it", async () => {
        const old = await oldProcess("t18")
        // Cleanup removes the Bash call that authored the record (the invoker's part is gone).
        const cleaned = old.raw.map((m) => m.info.id === "a2" ? { ...m, parts: [] } : m) as WithParts[]
        // Mutation-lane recovery reloads the sidecar into the LIVE state, whose phase is open.
        assert.ok(await restoreFromPersistence(old.state, old.sid, old.logger, cleaned))
        assert.equal(repairs(old.logger).length, 0, "R4 must not fire in live recovery")
        assert.equal(old.state.contextAwareness.managementPhaseActive, true, "the live phase survives the reload")
        assert.equal(old.state.initControlRecord?.invoker.callId, "bash-init", "the record survives for QF-4")
        assert.equal(reconcileInitControlRecord(old.state, cleaned, old.logger), "restored-boundary-gone")
        assert.equal(old.state.contextAwareness.managementPhaseActive, false, "QF-4 closed the orphaned phase")
        assert.equal(old.state.initManagementUsedThisEpoch, false, "and restored the latch once")
        assert.equal(old.state.initControlRecord, null, "the record is consumed by QF-4")
        assert.equal(old.state.persistPendingReason, "init-control-boundary-gone")
    })
})

describe("CP-ctx-068 §5 transient - the near-limit notice (T20)", () => {
    it("T20 control: saved criticalActive true; after a restart the near-limit notice repeats once", async () => {
        const sid = newSessionId("t20")
        const logger = makeLogger()
        const config = fullConfig()
        config.contextAwareness.mode = "optimize"
        const raw = [userMessage(sid, "u1", 100), assistantMessage(sid, "a1", 110, { tokens: 950_011 })]
        const atLimit = (state: SessionState) => {
            state.contextAwareness.activated = true
            state.contextAwareness.lastTokenCount = 950_011
            state.contextAwareness.lastTokenCountProvenance = "measured"
            state.contextAwareness.lastUsagePct = 95
            state.contextAwareness.criticalActive = true
        }
        const NOTICE = "approaching the model input limit. Consider"
        const inject = (state: SessionState) => {
            const messages = structuredClone(raw)
            insertManagementContext(state, config, logger, messages)
            return messages.flatMap((m) => m.parts.map((p: any) => p.text ?? "")).join("\n")
        }
        const old = liveState(sid)
        atLimit(old)
        assert.ok(inject(old).includes(NOTICE), "premise: the notice fires once in the old process")
        assert.equal(old.contextAwareness.criticalShown, true)
        assert.equal(inject(old).includes(NOTICE), false, "premise: and not again in that process")

        const fresh = asEnrolled(await saveAndRestore(old, logger, raw))
        assert.equal(fresh.contextAwareness.criticalActive, true, "criticalActive is restored")
        assert.equal(fresh.contextAwareness.criticalShown, false, "criticalShown is not saved (accepted residual)")
        atLimit(fresh) // the count the first resumed accounting step publishes
        assert.ok(inject(fresh).includes(NOTICE), "the notice repeats once after the restart")
        assert.equal(inject(fresh).includes(NOTICE), false, "and only once")
    })
})
