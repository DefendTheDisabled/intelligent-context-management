import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionMessage } from "@opencode/schema/session-message"
import { createIcmV2SessionState, type IcmV2SessionState } from "../lib/host/v2/session-state"
import { createIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"

test("shared session record has only named defaults, with no lifecycle or policy work", () => {
    const state = createIcmV2SessionState()
    assert.deepEqual(state, {
        policy: null,
        accounting: null,
        floor: null,
        ownerState: createIcmV2State(),
        labelEnrollmentPending: false,
        latestViewRevision: null,
        boundary: null,
        population: null,
        preparedPopulation: null,
        queueBasis: null,
        shellResultSpans: new Map(),
        released: false,
        forkRemap: null,
        forkRegionLaunches: new Map(),
        reconcilePending: false,
        lastPolicyReadMs: null,
    })
    assert.deepEqual(encodeIcmV2State(state.ownerState).blob, createIcmV2State())
})

test("shared defaults are detached and an owner map retains M1b's concrete basis/span types", () => {
    type Basis = { revision: number; compilerBasis: "M1b" }
    type Span = { bodyStart: number; bodyEnd: number; callID: string }
    const sessions = new Map<string, IcmV2SessionState<Basis, Span>>()
    sessions.set("session", createIcmV2SessionState<Basis, Span>())
    const first = sessions.get("session")!
    const second = createIcmV2SessionState()
    first.ownerState.importedCompanions.push(2)
    first.shellResultSpans.set("msg_shell" as SessionMessage.ID, {
        bodyStart: 10,
        bodyEnd: 20,
        callID: "sh123456",
    })
    first.queueBasis = { revision: 3, compilerBasis: "M1b" }
    first.forkRegionLaunches.set("callback", 2)
    assert.equal(first.queueBasis.compilerBasis, "M1b")
    assert.equal(first.shellResultSpans.get("msg_shell" as SessionMessage.ID)?.callID, "sh123456")
    assert.deepEqual(second.ownerState.importedCompanions, [])
    assert.equal(second.shellResultSpans.size, 0)
    assert.equal(second.queueBasis, null)
    assert.equal(second.forkRegionLaunches.size, 0)
})
