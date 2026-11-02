/**
 * R41 Phase A token-anchor seam (CP-ctx-074 §2.14; the director's ruling replaces the row-seq
 * `accumulationEpochStart`). K-8 `accumulationAnchor` is v1's effective anchor, `max(0, figure -
 * counter)` at the zeroing that wrote it, in the governing policy figure's own currency.
 *
 * Nothing here binds a real figure: the helpers take it explicitly, so every case runs on known
 * numbers. Phase B (M2a's kernel) binds the governing figure. Writer, driver and reset semantics
 * run on the C0 fake Core in host-v2-request-driver, host-v2-compaction and host-v2-writer-rebase.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { applyPolicyHistory, restorePolicyHistory } from "../lib/host/v2/lifecycle"
import {
    accumulationAnchorFor,
    createIcmV2State,
    decodeIcmV2State,
    encodeIcmV2State,
    resumeAccumulation,
    type IcmV2AccumulationFacts,
} from "../lib/host/v2/state"
import { effectiveAccumulationAnchor } from "../lib/state/persistence"
import { createSessionState } from "../lib/state/state"

const kernel = (over: Partial<IcmV2AccumulationFacts> = {}): IcmV2AccumulationFacts => ({
    accumulationAnchor: 1000,
    accumulationCounter: 0,
    accumulationNeedsDerive: false,
    accumulationAnchorNeedsReset: false,
    ...over,
})
const roundTrip = (anchor: number | null) => {
    const state = { ...createIcmV2State(), accumulationAnchor: anchor }
    return decodeIcmV2State(JSON.parse(JSON.stringify(encodeIcmV2State(state))))
}

test("R41 anchor schema: absent reads as null; exact values round-trip; the retired key and bad numbers are refused", () => {
    const { accumulationAnchor: _absent, ...legacy } = createIcmV2State()
    let decoded: ReturnType<typeof decodeIcmV2State> | undefined
    assert.doesNotThrow(() => {
        decoded = decodeIcmV2State({ version: 1, blob: legacy })
    }, "a blob written without the key stays valid")
    assert.equal(decoded?.accumulationAnchor, null)
    for (const anchor of [null, 0, 1234.5, 0.1 + 0.2, 123456789.123456789]) {
        assert.equal(roundTrip(anchor).accumulationAnchor, anchor, "stored exactly, never rounded")
    }
    const refused = [
        { ...createIcmV2State(), accumulationEpochStart: 4 },
        { ...createIcmV2State(), accumulationAnchor: -1 },
        { ...createIcmV2State(), accumulationAnchor: -0.001 },
        { ...createIcmV2State(), accumulationAnchor: Number.NaN },
        { ...createIcmV2State(), accumulationAnchor: Number.POSITIVE_INFINITY },
        { ...createIcmV2State(), accumulationAnchor: "7" },
    ]
    for (const blob of refused) assert.throws(() => decodeIcmV2State({ version: 1, blob }))
})

test("R41 anchor helpers: a zeroing writes max(0, figure - counter) in the figure's currency, unrounded", () => {
    assert.equal(accumulationAnchorFor(kernel({ accumulationCounter: 0 }), 1500), 1500)
    assert.equal(accumulationAnchorFor(kernel({ accumulationCounter: 400 }), 1500), 1100)
    assert.equal(accumulationAnchorFor(kernel({ accumulationCounter: 250.25 }), 1000.5), 750.25)
    assert.equal(
        accumulationAnchorFor(kernel({ accumulationCounter: 2000 }), 1500),
        0,
        "v1's floor",
    )
    assert.equal(accumulationAnchorFor(kernel({ accumulationCounter: 1500 }), 1500), 0)
})

test("R41 anchor helpers: unestablished, deferred, rebuild-pending and unknown-figure states", () => {
    // Nothing is anchored: v1 omits it, K-8 stores null.
    assert.equal(accumulationAnchorFor(kernel({ accumulationAnchor: undefined }), 1500), null)
    // Save-side v1 semantics survive reset settlement even while its live re-anchor is pending.
    const deferred = kernel({ accumulationAnchor: 900, accumulationAnchorNeedsReset: true })
    assert.equal(accumulationAnchorFor(deferred, 1500), 1500)
    // A restart rebuild has not consumed the restored anchor yet: it is written back unchanged.
    const pending = kernel({ accumulationAnchor: 900, accumulationNeedsDerive: true })
    assert.equal(accumulationAnchorFor(pending, 1500), 900)
    // No governing figure known yet: the kernel's own anchor, not a guess.
    assert.equal(accumulationAnchorFor(kernel({ accumulationAnchor: 900 }), null), 900)
})

test("R41 anchor helpers: v1's effectiveAccumulationAnchor gives the same number wherever it saves one", () => {
    for (const [figure, counter] of [
        [1500, 0],
        [1500, 400],
        [1000.5, 250.25],
        [1500, 2000],
        [0, 0],
    ]) {
        const state = createSessionState()
        state.accumulationAnchor = 1
        state.accumulationCounter = counter
        state.contextAwareness.lastTokenCount = figure
        assert.equal(accumulationAnchorFor(state, figure), effectiveAccumulationAnchor(state))
        state.accumulationAnchorNeedsReset = true
        assert.equal(accumulationAnchorFor(state, figure), effectiveAccumulationAnchor(state))
    }
    const unanchored = createSessionState()
    unanchored.contextAwareness.lastTokenCount = 1500
    assert.equal(effectiveAccumulationAnchor(unanchored), undefined, "v1 omits an unanchored save")
    assert.equal(accumulationAnchorFor(unanchored, 1500), null, "K-8 stores that as null")
})

test("R41 anchor helpers: the first governing figure after a restart rebuilds max(0, figure - anchor)", () => {
    assert.deepEqual(resumeAccumulation(400, 1000), { counter: 600, anchor: 400 })
    assert.deepEqual(resumeAccumulation(400.5, 1000.75), { counter: 600.25, anchor: 400.5 })
    assert.deepEqual(resumeAccumulation(0, 1000), { counter: 1000, anchor: 0 }, "0 is an anchor")
    assert.deepEqual(resumeAccumulation(1500, 1000), { counter: 0, anchor: 1500 }, "v1's floor")
    assert.deepEqual(resumeAccumulation(null, 1000), { counter: 0, anchor: 1000 }, "null seeds")
})

test("R41 anchor restore: a stored anchor queues v1's resume rebuild; null leaves a never-saved session", () => {
    const policy = restorePolicyHistory(roundTrip(1234.5), SESSION)
    assert.equal(policy.accumulationAnchor, 1234.5)
    assert.equal(policy.accumulationNeedsDerive, true)
    assert.equal(policy.accumulationAnchorNeedsReset, false)
    assert.equal(policy.accumulationCounter, 0, "the counter is derived, never restored")
    const zero = restorePolicyHistory(roundTrip(0), SESSION)
    assert.equal(zero.accumulationAnchor, 0, "0 is a real anchor, not the unestablished one")
    assert.equal(zero.accumulationNeedsDerive, true)
    const fresh = restorePolicyHistory(roundTrip(null), SESSION)
    assert.equal(fresh.accumulationAnchor, undefined)
    assert.equal(fresh.accumulationNeedsDerive, false)
    assert.equal(fresh.accumulationAnchorNeedsReset, false)
})

test("R41 anchor restore: written at a zeroing, stored, restored and resumed reproduces the counter", () => {
    const written = accumulationAnchorFor(kernel({ accumulationAnchor: 1500 }), 1500)
    const policy = restorePolicyHistory(roundTrip(written), SESSION)
    const resumed = resumeAccumulation(policy.accumulationAnchor ?? null, 1900)
    assert.deepEqual(resumed, { counter: 400, anchor: 1500 }, "the growth since the zeroing")
    // CP-ctx-068's capped residual: management shrank the context across the restart.
    assert.equal(resumeAccumulation(policy.accumulationAnchor ?? null, 1200).counter, 0)
})

test("R41 anchor: applyPolicyHistory never overwrites the kernel's live anchor or counter", () => {
    const policy = createSessionState()
    policy.accumulationAnchor = 111
    policy.accumulationCounter = 222
    const durable = { ...createIcmV2State(), accumulationAnchor: 999 }
    applyPolicyHistory(policy, durable)
    applyPolicyHistory(policy, durable, createIcmV2State())
    assert.equal(policy.accumulationAnchor, 111)
    assert.equal(policy.accumulationCounter, 222)
    assert.equal(policy.accumulationNeedsDerive, false)
})
