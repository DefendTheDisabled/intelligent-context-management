import assert from "node:assert/strict"
import { test } from "node:test"
import { witnessCompactionWarning } from "./native-compaction-warning-fixture"
import { createIcmV2RequestDriver } from "../lib/host/v2/request-driver"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { deepCloneConfig, defaultConfig } from "../lib/config"
import { facts, SESSION } from "../.c0/packages/core/test/acf/context/suite"
import type { IcmV2OwnerSession } from "../lib/host/v2/owner"

/** Direct driver-port controls complement the actual assembly/sink witness below.
 * A held promise tests dependency ordering, not elapsed latency or budget sufficiency. */
function warningPort(warn: (message: string) => Promise<void>) {
    const config = deepCloneConfig(defaultConfig), state = createSessionState()
    const entry = createIcmV2SessionState() as IcmV2OwnerSession
    entry.policy = state
    state.sessionId = SESSION
    const errors: string[] = []
    const logger: any = { forSession: () => logger, error: (message: string) => errors.push(message),
        info() {}, warn() {}, debug() {} }
    let peers = 0
    const driver = createIcmV2RequestDriver({ config, logger, getSlot: () => entry, warn,
        active: () => true,
        accounting: { preRender: async () => { peers++ }, project: async () => ({ figure: 0, overTrigger: false }),
            prepared: async () => {}, floor: async () => ({}) },
        appliedCalls: { preRender: async () => {} }, synthetic: async () => { throw new Error("human warning must not use a model carrier") },
        persist: async () => true, reconcile: async () => { throw new Error("no context capture in this port control") } })
    const current = { ...facts(), capacity: { ...facts().capacity, auto: true } }
    driver.observeFacts(current)
    return { driver, state, entry, config, current, errors, peers: () => peers }
}

test("M2a compaction warning: actual native sink, once through compaction; false stays silent and cold scope is fresh", async () => {
    await witnessCompactionWarning()
})

test("M2a compaction warning: stale facts and released owners cannot warn; observed false is not setup configuration", async () => {
    const sent: string[] = [], h = warningPort(async (message) => { sent.push(message) })
    try {
        await h.driver.hooks.preRender({ ...h.current })
        assert.equal(sent.length, 0, "an equal-looking but unobserved facts object supplies no current observation")
        h.current.capacity.auto = false
        h.config.compactionAuto = true
        await h.driver.hooks.preRender(h.current)
        assert.equal(sent.length, 0)
        assert.equal(h.state.compactionMisconfigWarned, false)
        h.current.capacity.auto = true
        h.entry.released = true
        await h.driver.hooks.preRender(h.current)
        assert.equal(sent.length, 0)
        h.entry.released = false
        await h.driver.hooks.preRender(h.current)
        assert.equal(sent.length, 1)
        assert.match(sent[0], /^\[ICM\] OpenCode auto-compaction detected;/)
        assert.equal(h.peers(), 2, "valid preRender peers continue; no reads, counts or writes are added by the warning")
    } finally { h.driver.dispose() }
})

test("M2a compaction warning: a held operator promise never blocks peer preparation or duplicates admission", async () => {
    let release!: () => void, sent = 0, done = false
    const pending = new Promise<void>((resolve) => { release = resolve })
    const h = warningPort(() => { sent++; return pending })
    const preparation = h.driver.hooks.preRender(h.current).then(() => { done = true })
    try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(done, true, "operator delivery is not a dependency of preRender")
        assert.equal(h.peers(), 1)
        await h.driver.hooks.preRender(h.current)
        assert.equal(sent, 1, "the flag is committed before asynchronous operator admission")
    } finally { release(); await preparation; h.driver.dispose() }
})

for (const kind of ["rejected", "synchronous"] as const)
test(`M2a compaction warning: ${kind} operator failure is contained and recorded without retrying the warning`, async () => {
    let calls = 0
    const h = warningPort(() => {
        calls++
        if (kind === "synchronous") throw new Error("synchronous operator failure")
        return Promise.reject(new Error("rejected operator failure"))
    })
    try {
        await assert.doesNotReject(h.driver.hooks.preRender(h.current))
        assert.equal(h.peers(), 1)
        assert.deepEqual(h.errors, ["ICM compaction operator warning failed"])
        assert.equal(h.state.compactionMisconfigWarned, true)
        await h.driver.hooks.preRender(h.current)
        assert.equal(calls, 1)
        assert.equal(h.peers(), 2)
    } finally { h.driver.dispose() }
})
