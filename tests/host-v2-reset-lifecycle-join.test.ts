import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2Lifecycle } from "../lib/host/v2/lifecycle"
import { createIcmV2State } from "../lib/host/v2/state"
import { commitIcmV2State } from "../lib/host/v2/state-commit"
import { createIcmV2ResetDelivery } from "../lib/host/v2/reset-delivery"
import type { ContextDomain, LifecycleEvent, View } from "../lib/host/v2/owner-contract"
import type { IcmV2SessionState } from "../lib/host/v2/session-state"
import { deepCloneConfig, defaultConfig } from "../lib/config"

const INVOKER = "msg_reset_lifecycle_invoker" as NonNullable<ReturnType<typeof createIcmV2State>["initControlRecord"]>["messageID"]
const CALL = "reset_lifecycle_call"
const logger: any = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return logger } }

/** The reader is deliberately inert: these tests establish the lifecycle callback's
 * raw-read/order/CAS contract, not M1b graph reconstruction or native CLI admission. */
async function setup(initControl = true, rebase = false) {
    const events: LifecycleEvent[] = []
    const core = createFake([
        { seq: 0, message: decodeRow({ id: "msg_reset_lifecycle_goal", type: "user", text: "Fixture goal before the command", time: { created: 0 } }) },
        { seq: 1, message: decodeRow({ id: INVOKER, type: "assistant", agent: "build",
        model: facts().model, time: { created: 1, completed: 2 }, content: [{ type: "tool", id: CALL, name: "shell",
            state: { status: "completed", input: { command: "icm-cmd init-management" }, content: [{ type: "text", text: "done" }] },
            time: { created: 1, completed: 2 } }] }) }], { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true,
        hooks: { ...FOUNDATION_OWNER.hooks, lifecycle: async (event) => { events.push(event) } } })
    await core.drive.enroll(facts())
    const saved = createIcmV2State()
    saved.initManagementUsedThisEpoch = initControl
    if (initControl) saved.initControlRecord = { source: "tool", messageID: INVOKER, seq: 1, callID: CALL, epoch: 0, used: false }
    const initial = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    assert.ok((await commitIcmV2State(core.domain, SESSION, { base: initial.revision, author: { kind: "preparation" }, state: saved })).ok)
    let loseOnce = rebase
    const context: ContextDomain = { ...core.domain, commit: async (sessionID, input) => {
        if (loseOnce) {
            loseOnce = false
            const external = { ...saved, stats: { ...saved.stats, totalManageTokens: 17 } }
            const changed = await commitIcmV2State(core.domain, SESSION, { base: input.base, author: { kind: "preparation" }, state: external })
            assert.ok(changed.ok, JSON.stringify(changed))
            return { ok: false, rejected: [{ code: "stale-base" }] }
        }
        return core.domain.commit(sessionID, input)
    } }
    const slots = new Map<typeof SESSION, IcmV2SessionState>()
    const observations: Array<{ view: View; hadInit: boolean }> = []
    let check: ((event: LifecycleEvent, entry: IcmV2SessionState, view: View) => Promise<void>) | undefined
    const controller = createIcmV2Lifecycle({ context, sessions: slots,
        reader: { restore: async () => {}, operationsSurvive: async (_id, ops) => ops.map(() => true) },
        reconcileResetInvoker: async (event, entry, view) => {
            assert.ok(entry, "a cold reaction must not invoke warm reset reconciliation")
            observations.push({ view, hadInit: entry.ownerState.initControlRecord !== null })
            await check?.(event, entry, view)
        }, invalidatePlaceholders() {}, queueDropped() {}, log() {},
    })
    return { core, context, slots, observations, controller, events,
        check: (next: NonNullable<typeof check>) => { check = next },
    }
}

test("reset lifecycle join: warm evidence runs before init repair, including the one fresh CAS rebase", async () => {
    const h = await setup(true, true)
    const entry = await h.controller.restore(SESSION, await h.core.domain.view(SESSION, { presented: false, boundary: "latest" }))
    assert.ok(entry)
    await h.core.drive.revert(1)
    const event = h.events.at(-1)!
    assert.equal(event.type, "revert")
    await h.controller.lifecycle(event)
    assert.equal(h.observations.length, 2, "the stale retry must reconcile reset against its newer raw read too")
    assert.ok(h.observations.every((item) => item.hadInit), "init-control memory was not repaired before reset reconciliation")
    assert.ok(h.observations[1].view.revision > h.observations[0].view.revision)
    assert.ok(h.observations.every((item) => !item.view.rows.some((row) => row.id === INVOKER)))
    assert.equal(entry.ownerState.initControlRecord, null)
    assert.equal(entry.ownerState.stats.totalManageTokens, 17)
})

test("reset lifecycle join: a cold reaction has no warm reset authority to reconcile", async () => {
    const h = await setup(false)
    await h.controller.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.equal(h.observations.length, 0)
    assert.ok(h.slots.get(SESSION)?.policy)
})

test("reset lifecycle join: actual typed revert ends the real reset policy before later lifecycle work", async () => {
    const h = await setup(false)
    const entry = await h.controller.restore(SESSION, await h.core.domain.view(SESSION, { presented: false, boundary: "latest" }))
    assert.ok(entry?.policy)
    const state = entry.policy
    state.resetActive = state.allPromoted = true
    state.contextAwareness.managementPhaseActive = true
    state.phaseReason = "in-session-reset"
    state.resetCarrier = { invoker: { kind: "tool-call", messageId: INVOKER, partId: `${INVOKER}#0`, callId: CALL },
        appended: true, presentationPending: false, retargetedPhase: { reason: "optimization-checkpoint" } }
    const reset = createIcmV2ResetDelivery({ context: h.context, config: deepCloneConfig(defaultConfig), logger })
    h.check(async (event, owned, view) => { await reset.lifecycle(event, view, owned.policy!) })
    await h.core.drive.revert(1)
    await h.controller.lifecycle(h.events.at(-1)!)
    assert.equal(state.resetActive, false)
    assert.equal(state.allPromoted, false)
    assert.ok(state.resetEndThisPreparation)
    reset.dispose()
})
