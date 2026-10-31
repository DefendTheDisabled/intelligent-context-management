import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionMessage } from "@opencode/schema/session-message"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"

test("shared session record has only named defaults, with no lifecycle or policy work", () => {
    const state = createIcmV2SessionState()
    assert.deepEqual(state, {
        policy: null,
        meta: createIcmV2State(),
        latestViewRevision: null,
        boundary: null,
        population: null,
        preparedPopulation: null,
        queueBasis: null,
        shellResultSpans: new Map(),
        released: false,
        forkRemap: null,
        reconcilePending: false,
    })
    assert.deepEqual(encodeIcmV2State(state.meta).blob, createIcmV2State())
})

test("shared session defaults are detached, and M1b can supply its concrete basis/span types", () => {
    const first = createIcmV2SessionState<
        { revision: number; compilerBasis: "M1b" },
        { bodyStart: number; bodyEnd: number; callID: string }
    >()
    const second = createIcmV2SessionState()
    first.meta.importedCompanions.push(2)
    first.shellResultSpans.set("msg_shell" as SessionMessage.ID, {
        bodyStart: 10,
        bodyEnd: 20,
        callID: "sh123456",
    })
    first.queueBasis = { revision: 3, compilerBasis: "M1b" }
    assert.equal(first.queueBasis.compilerBasis, "M1b")
    assert.deepEqual(second.meta.importedCompanions, [])
    assert.equal(second.shellResultSpans.size, 0)
    assert.equal(second.queueBasis, null)
})
