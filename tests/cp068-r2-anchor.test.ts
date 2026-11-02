/**
 * CP-ctx-068 R2 - accumulated work survives a same-currency restart (§6 T8, T9-T9h, T19).
 *
 * Every restore goes into a FRESH state with empty in-process stores (no forward observations, no
 * reading identity): `saveAndRestore` builds a new `createSessionState` over the same counter
 * registry and nothing else. Where a resumed process takes a NEW reading, the test records that
 * reading's request through the real `chat.params` hook in the resumed process, as production
 * does - a record made after the restore, named here. Counts are deliberately non-round so a
 * fractional or rounded amount cannot pass by coincidence (SAMS :1048).
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { snapshotPersistedSessionState } from "../lib/state/persistence.js"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline.js"
import { settleAppliedReset } from "../lib/state/phase-lifecycle.js"
import { enterOverflowPhase, projectOverflow } from "../lib/messages/overflow-protection.js"
import { enterCapacityPhaseOnFigure, preflightOverflowAccounting, updateContextUsage } from "../lib/hooks.js"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { LEGACY_BODY_PROFILE_ID } from "../lib/state/ordinary-counter-epoch.js"
import { epochBodyDescriptor } from "../lib/state/ordinary-accounting.js"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { DISCRIMINATING_PRIMITIVE, injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import {
    A, accept, asEnrolled, assistantMessage, config, liveState, makeLogger, newSessionId, observe,
    saveAndRestore, toolPart, userMessage,
} from "./cp068-fixture.js"
import type { SessionState, WithParts } from "../lib/state/types.js"

type Kind = "modern" | "legacy"
const KINDS = ["legacy", "modern"] as const
const OTHER_API = { ...A, apiModelId: "claude-other-5" }

interface Proc { kind: Kind; sid: string; logger: any; state: SessionState; msgs: WithParts[]; n: number }

/** Append one user request and its tokenized reading `a<n>`; returns the reading's ID. */
function push(p: Proc, count: number): string {
    p.n++
    const id = `a${p.n}`
    p.msgs.push(userMessage(p.sid, `u${p.n}`, p.n * 100),
        assistantMessage(p.sid, id, p.n * 100 + 50, { tokens: count, tools: [toolPart(`c-${id}`)] }))
    return id
}

/** Append post-anchor work with no reading, so the next step is HELD under an active hold. */
function pushWork(p: Proc): void {
    p.n++
    p.msgs.push(userMessage(p.sid, `w${p.n}`, p.n * 100,
        [{ id: `w${p.n}-text`, type: "text", text: "post-anchor work ".repeat(20) }]))
}

/** Account the newest reading in `state`, recording its request first (in THAT process). */
async function apply(p: Proc, state: SessionState, id: string | null, request?: SessionState["modelLimitsFor"]) {
    if (id !== null) await observe(state, id)
    if (request !== undefined) state.modelLimitsFor = request
    accept(state, p.logger, [...p.msgs])
}

async function start(kind: Kind, counts: number[], injected?: SessionState["ordinaryCounters"]): Promise<Proc> {
    const registry = injected ?? (kind === "modern" ? (await injectedModernRegistry()).registry : undefined)
    const sid = newSessionId(`r2${kind}`)
    const p: Proc = { kind, sid, logger: makeLogger(), state: liveState(sid, registry), msgs: [], n: 0 }
    for (const count of counts) await apply(p, p.state, push(p, count))
    const body = epochBodyDescriptor(p.state.ordinaryCounterEpoch)
    assert.ok(body, "premise: the accepted BODY is countable")
    assert.equal(body.profileId === LEGACY_BODY_PROFILE_ID, kind === "legacy",
        `premise: ${kind} BODY`)
    return p
}

/** Save `state` and restore it into a fresh state: the restart. */
async function restart(p: Proc, state: SessionState = p.state): Promise<SessionState> {
    const fresh = asEnrolled(await saveAndRestore(state, p.logger, [...p.msgs]))
    assert.equal(fresh.ordinaryReadingIdentity, null, "premise: nothing accepted in the resumed process")
    assert.equal(fresh.ordinaryRequestObservations.size, 0, "premise: no forward observations")
    return fresh
}

const savedAnchor = (state: SessionState) =>
    (snapshotPersistedSessionState(state) as any).session.accumulationAnchor as number | undefined
const holdActive = (state: SessionState) => state.contextAwareness.postManagementBaseline?.active === true

describe("CP-ctx-068 R2 - effective anchor (T9, T9b, T9c)", () => {
    for (const kind of KINDS) {
        it(`T9 (${kind}): 100,003 -> 150,017 -> 120,011 saves 69,997 and restores 50,014`, async () => {
            const p = await start(kind, [100_003, 150_017, 120_011])
            assert.equal(p.state.accumulationCounter, 50_014, "premise: the running process ignores the fall")
            assert.equal(savedAnchor(p.state), 69_997, "the effective anchor, not the raw 100,003")
            const fresh = await restart(p)
            assert.equal(fresh.accumulationAnchor, 69_997)
            assert.equal(fresh.accumulationNeedsDerive, true)
            await apply(p, fresh, null) // the same (bound) reading
            assert.equal(fresh.accumulationCounter, 50_014, "counter equals the running process's")
            assert.equal(fresh.accumulationNeedsDerive, false)
            const id = push(p, 130_029)
            await apply(p, p.state, id)
            await apply(p, fresh, id)
            assert.equal(p.state.accumulationCounter, 60_032)
            assert.equal(fresh.accumulationCounter, 60_032, "the next reading counts only its rise")
        })

        it(`T9b (${kind}): a management application between, then a clean reading`, async () => {
            const p = await start(kind, [100_003, 150_017])
            armPostManagementBaseline(p.state, p.msgs, 110_009, 11) // the application's post-apply estimate
            await apply(p, p.state, push(p, 125_021)) // a post-anchor reading releases the hold
            assert.equal(holdActive(p.state), false, "premise: the hold released")
            assert.equal(p.state.accumulationCounter, 65_026, "premise: 50,014 + (125,021 - 110,009)")
            const fresh = await restart(p)
            await apply(p, fresh, null)
            assert.equal(fresh.accumulationCounter, p.state.accumulationCounter)
        })

        it(`T9c (${kind}): a counter above the count saves anchor 0, logs the clamp, restores the count`, async () => {
            const p = await start(kind, [100_003, 150_017, 40_009])
            assert.equal(p.state.accumulationCounter, 50_014, "premise: the counter exceeds the count")
            const before = p.logger.events.length
            const fresh = await restart(p)
            const clamp = p.logger.events.slice(before).find((e: any) => e.message === "Accumulation anchor clamped at save")
            assert.deepEqual(clamp?.fields, { lastTokenCount: 40_009, accumulationCounter: 50_014 })
            assert.equal(fresh.accumulationAnchor, 0)
            await apply(p, fresh, null)
            assert.equal(fresh.accumulationCounter, 40_009, "residual (a): the count, not the live 50,014")
        })
    }
})

describe("CP-ctx-068 R2 - holds (T8, T9e)", () => {
    it("T8: a modern hold active at save is restored, and the first post-anchor reading releases it", async () => {
        const p = await start("modern", [50_003, 100_011])
        armPostManagementBaseline(p.state, p.msgs, 90_017, 9)
        const fresh = await restart(p)
        assert.equal(holdActive(fresh), true, "the modern hold is restored")
        assert.equal(fresh.contextAwareness.postManagementBaseline?.baselineCount, 90_017)
        assert.equal(fresh.contextAwareness.lastTokenCount, 90_017)
        assert.equal(fresh.accumulationAnchor, 40_009, "90,017 - 50,008")
        pushWork(p)
        await apply(p, p.state, null)
        await apply(p, fresh, null)
        assert.equal(holdActive(fresh), true, "a step with no post-anchor reading stays held")
        assert.equal(fresh.accumulationCounter, p.state.accumulationCounter)
        const id = push(p, 95_023)
        await apply(p, p.state, id)
        await apply(p, fresh, id)
        assert.equal(holdActive(fresh), false, "the first post-anchor reading releases it")
        assert.equal(fresh.contextAwareness.lastTokenCount, 95_023)
        assert.equal(fresh.contextAwareness.lastTokenCountProvenance, "measured")
        assert.equal(fresh.accumulationCounter, p.state.accumulationCounter)
    })

    for (const kind of KINDS) {
        for (const release of [100_000, 101_000]) {
            it(`T9e (${kind}, release ${release}): the first resumed HOLD step keeps its growth (C-M1)`, async () => {
                const p = await start(kind, [50_003, 100_011]) // counter 50,008
                armPostManagementBaseline(p.state, p.msgs, 100_019, 10)
                let fresh = await restart(p)
                assert.equal(fresh.accumulationAnchor, 50_011, "100,019 - 50,008")
                for (let i = 0; i < 2; i++) {
                    fresh = await restart(p, fresh)
                    assert.equal(fresh.accumulationAnchor, 50_011, "repeated saves keep the anchor before the rebuild")
                    assert.equal(fresh.accumulationNeedsDerive, true)
                }
                pushWork(p)
                await apply(p, p.state, null)
                await apply(p, fresh, null)
                const growth = p.state.contextAwareness.lastTokenCount! - 100_019
                assert.ok(growth > 0 && growth < 981, `premise: a small post-anchor growth (${growth})`)
                assert.equal(fresh.accumulationNeedsDerive, false, "rebuilt at the held step")
                assert.equal(p.state.accumulationCounter, 50_008 + growth)
                assert.equal(fresh.accumulationCounter, 50_008 + growth, "equal to the running process")
                const id = push(p, release)
                await apply(p, p.state, id)
                await apply(p, fresh, id)
                assert.equal(holdActive(fresh), false)
                const expected = release === 100_000 ? 50_008 + growth : 50_989
                assert.equal(p.state.accumulationCounter, expected)
                assert.equal(fresh.accumulationCounter, expected, "the release counts only its rise")
            })
        }
    }
})

describe("CP-ctx-068 R2 - re-zeroing cancels the rebuild (T9d, T9f)", () => {
    for (const kind of KINDS) {
        it(`T9d (${kind}): a settled reset never resurrects pre-reset progress (C-M2)`, async () => {
            for (const done of [false, true]) {
                for (const second of [false, true]) {
                    const label = `${done ? "rebuild done" : "rebuild pending"}, ${second ? "two restarts" : "one restart"}`
                    const p = await start(kind, [50_003, 100_011])
                    armPostManagementBaseline(p.state, p.msgs, 100_019, 10)
                    const fresh = await restart(p)
                    if (done) {
                        await apply(p, fresh, null)
                        assert.equal(fresh.accumulationNeedsDerive, false, `premise (${label})`)
                        assert.equal(fresh.accumulationCounter, 50_008, `premise (${label})`)
                    }
                    fresh.resetActive = true
                    armPostManagementBaseline(fresh, p.msgs, 80_021, 8) // the reset's post-apply estimate
                    settleAppliedReset(fresh, 1_000_000)
                    assert.equal(fresh.accumulationNeedsDerive, false, `${label}: the reset cancels the rebuild`)
                    assert.equal(savedAnchor(fresh), 80_021, `${label}: anchor saved 80,021`)
                    let again = await restart(p, fresh)
                    if (second) again = await restart(p, again)
                    assert.equal(again.accumulationAnchor, 80_021, label)
                    await apply(p, again, null) // a same-currency 80,021 reading (held, no growth)
                    assert.equal(again.contextAwareness.lastTokenCount, 80_021, `premise (${label})`)
                    assert.equal(again.accumulationCounter, 0, `${label}: counter 0`)
                }
            }
        })
    }

    it("T9f: checkpoint fire and capacity entry over a pending rebuild clear the flag; the save follows", async () => {
        for (const [count, label] of [[260_029, "checkpoint fire"], [910_037, "capacity entry"]] as const) {
            const p = await start("legacy", [100_003, 120_011])
            const fresh = await restart(p)
            assert.equal(fresh.accumulationNeedsDerive, true, `premise (${label})`)
            await apply(p, fresh, push(p, count))
            if (label === "checkpoint fire") assert.equal(fresh.assessmentCheckpointActive, true, `premise (${label})`)
            else assert.equal(fresh.phaseReason, "capacity-threshold", `premise (${label})`)
            assert.equal(fresh.accumulationNeedsDerive, false, label)
            assert.equal(fresh.accumulationCounter, 0, label)
            assert.equal(fresh.accumulationAnchor, count, label)
            assert.equal(savedAnchor(fresh), count, `${label}: the save follows the zeroed counter`)
        }
    })

    it("T9f: overflow entry over a pending rebuild clears the flag; the save follows", async () => {
        const p = await start("legacy", [30_011, 40_019])
        const fresh = await restart(p)
        assert.equal(fresh.accumulationNeedsDerive, true, "premise: rebuild pending")
        assert.equal(fresh.accumulationAnchor, 30_011)
        fresh.modelContextLimit = 50_000
        fresh.modelInputLimit = 50_000
        fresh.contextAwareness.usableCapacity = 50_000
        fresh.contextAwareness.lastTokenCount = 40_019
        p.n++
        p.msgs.push(userMessage(p.sid, `u${p.n}`, p.n * 100), assistantMessage(p.sid, `big${p.n}`, p.n * 100 + 50, {
            tokens: null, tools: [toolPart("c-big", "read", "overflow output ".repeat(8_000))] }))
        const overflowConfig: any = deepCloneConfig(defaultConfig)
        overflowConfig.contextAwareness.overflowProtection = { enabled: true, safetyMargin: 2_000, operationalRoom: 4_000,
            deprioritizeBelowTokens: 100, maxWithheldOutputs: 16, reRunSafeTools: ["read", "grep", "glob", "list"],
            excludedTools: [] }
        // R47: this is the retained entry/anchor KERNEL, not a v1 request writer.
        // Actual Native floor/proof/directive joins are exercised separately by
        // host-v2-r47-reset-floor; do not fabricate an O writeback here.
        const projection = projectOverflow(fresh, overflowConfig, [...p.msgs], new Set())!
        assert.ok(projection.projected > projection.triggerThreshold, "premise: overflow triggered")
        enterOverflowPhase(fresh, projection.projected, p.logger)
        assert.equal(fresh.phaseReason, "overflow", "premise: overflow entered its phase")
        assert.equal(fresh.accumulationNeedsDerive, false)
        assert.equal(fresh.accumulationCounter, 0)
        assert.equal(fresh.accumulationAnchor, projection.projected)
        assert.equal(savedAnchor(fresh), fresh.contextAwareness.lastTokenCount,
            "the save follows the zeroed counter, not the restored 30,011")
    })
})

describe("CP-ctx-068 R2 - frozen steps (T9g)", () => {
    // Saved 120,011 with 50,008 accumulated (anchor 70,003). A frozen step's request names another
    // API model while its record names the saved one, so the currency continues but the step freezes.
    const frozen = OTHER_API
    const clean = { ...A }
    for (const kind of KINDS) {
        it(`T9g (${kind}): one frozen first step keeps the rebuild; 10K above the running process (residual)`, async () => {
            const p = await start(kind, [70_003, 120_011])
            const fresh = await restart(p)
            const b = push(p, 130_017)
            await apply(p, p.state, b, frozen)
            await apply(p, fresh, b, frozen)
            assert.equal(fresh.accumulationCounter, 60_014, "the rebuild is kept through the freeze")
            assert.equal(p.state.accumulationCounter, 50_008)
            const c = push(p, 140_023)
            await apply(p, p.state, c, clean)
            await apply(p, fresh, c, clean)
            assert.equal(p.state.accumulationCounter, 60_014)
            assert.equal(fresh.accumulationCounter, 70_020, "the frozen step's rise is counted once")
        })

        it(`T9g (${kind}): two frozen steps: 60K, 60K, 70K`, async () => {
            const p = await start(kind, [70_003, 120_011])
            const fresh = await restart(p)
            const seen: number[] = []
            for (const [count, request] of [[130_017, frozen], [150_029, frozen], [160_037, clean]] as const) {
                const id = push(p, count)
                await apply(p, p.state, id, request)
                await apply(p, fresh, id, request)
                seen.push(fresh.accumulationCounter)
            }
            assert.deepEqual(seen, [60_014, 60_014, 70_022])
            assert.equal(p.state.accumulationCounter, 60_016)
        })

        it(`T9g (${kind}): a save and a second restart between B and C change nothing`, async () => {
            const p = await start(kind, [70_003, 120_011])
            const fresh = await restart(p)
            const b = push(p, 130_017)
            await apply(p, fresh, b, frozen)
            assert.equal(fresh.accumulationCounter, 60_014)
            const again = await restart(p, fresh)
            assert.equal(again.accumulationAnchor, 70_003, "130,017 - 60,014")
            await apply(p, again, push(p, 140_023), clean)
            assert.equal(again.accumulationCounter, 70_020)
        })

        it(`T9g (${kind}): first step unfrozen, a later step frozen: equal to the running process`, async () => {
            const p = await start(kind, [70_003, 120_011])
            const fresh = await restart(p)
            for (const [count, request] of [[130_017, clean], [150_029, frozen], [160_037, clean]] as const) {
                const id = push(p, count)
                await apply(p, p.state, id, request)
                await apply(p, fresh, id, request)
                assert.equal(fresh.accumulationCounter, p.state.accumulationCounter, `at ${count}`)
            }
            assert.equal(fresh.accumulationCounter, 70_022)
        })
    }
})

describe("CP-ctx-068 R2 - declined first step and overflow writeback (T9h boundary)", () => {
    it("T9h: a declined first step in an open phase, an overflow writeback, then a counted step - difference recorded", async () => {
        // The old O-writeback producer is not replaced by a manual scalar write.
        // Keep this boundary explicit while independent restart kernels execute.
        const { applyOverflowProtection } = await import("../lib/messages/overflow-protection.js")
        // A step whose HOLD walk cannot count declines (`sync.ts` readingUsable:false), writes no
        // count and so postpones the rebuild. Overflow then writes its projection as the count and,
        // with a phase already open, does not re-zero. The running process counts from that
        // projection; the rebuild nets across it. CP residual (a)'s boundary: recorded, not owed.
        const BOOM = "BOOM-UNCOUNTABLE"
        let failing = false
        const { registry } = await injectedModernRegistry({ primitive: (text) => {
            if (failing && text.includes(BOOM)) throw new Error("injected count failure")
            return DISCRIMINATING_PRIMITIVE(text)
        } })
        const p = await start("modern", [50_003, 100_011], registry) // counter 50,008
        armPostManagementBaseline(p.state, p.msgs, 100_019, 10)
        const fresh = await restart(p)
        assert.equal(fresh.accumulationAnchor, 50_011, "premise: 100,019 - 50,008")
        for (const s of [p.state, fresh]) {
            s.contextAwareness.activated = true
            s.contextAwareness.managementPhaseActive = true
            s.phaseReason = "optimization-checkpoint"
            s.modelContextLimit = s.modelInputLimit = 105_000
            s.contextAwareness.usableCapacity = 105_000
        }
        p.n++
        p.msgs.push(userMessage(p.sid, `w${p.n}`, p.n * 100,
            [{ id: `w${p.n}-text`, type: "text", text: `${BOOM} ${"growth ".repeat(3_000)}` }]))
        const overflowConfig: any = deepCloneConfig(defaultConfig)
        overflowConfig.contextAwareness.overflowProtection = { enabled: true, safetyMargin: 2_000, operationalRoom: 4_000,
            deprioritizeBelowTokens: 100, maxWithheldOutputs: 16, reRunSafeTools: ["read"], excludedTools: ["read"] }
        failing = true
        for (const s of [p.state, fresh]) {
            accept(s, p.logger, [...p.msgs])
            assert.equal(s.contextAwareness.lastTokenCount, 100_019, "the declined step writes no count")
            assert.equal(s.overflowBoundEffects.fullProjectionRequired, true, "premise: the step declined")
            const result = applyOverflowProtection(s, p.logger, overflowConfig, [...p.msgs], new Set())
            assert.equal(result.triggered, true, "premise: overflow wrote its projection")
            assert.equal(s.phaseReason, "optimization-checkpoint", "an open phase is not re-zeroed")
        }
        assert.equal(fresh.accumulationNeedsDerive, true, "the declined step postponed the rebuild")
        const projection = fresh.contextAwareness.lastTokenCount!
        assert.equal(p.state.contextAwareness.lastTokenCount, projection)
        assert.ok(projection > 100_019, "premise: the projection is above the held count")
        failing = false
        for (const s of [p.state, fresh]) accept(s, p.logger, [...p.msgs])
        const count = fresh.contextAwareness.lastTokenCount!
        assert.equal(p.state.contextAwareness.lastTokenCount, count)
        assert.ok(count > 100_019 && count < projection, `premise: the counted step lands between (${count})`)
        assert.equal(fresh.accumulationNeedsDerive, false)
        assert.equal(p.state.accumulationCounter, 50_008, "the running process ignores the fall from the projection")
        assert.equal(fresh.accumulationCounter, count - 50_011, "the rebuild nets across the writeback")
        assert.equal(fresh.accumulationCounter - p.state.accumulationCounter, count - 100_019,
            "recorded difference: the held count's rise to the counted step")
    })
})

describe("CP-ctx-068 R2 - late capacity entry over a pending rebuild (T9f)", () => {
    it("T9f: retained late capacity entry clears a pending rebuild; the save follows the zeroed counter", async () => {
        // The late entry (`enterCapacityPhaseOnFigure`) fires on the next-request figure N after
        // accounting. Accounting reaches the rebuild on any counted step, so the rebuild is still
        // pending at the entry only when the step declined: here, a HOLD walk that cannot count.
        // N then comes from overflow's full projection - between 90% and overflow's own trigger.
        const BOOM = "BOOM-UNCOUNTABLE"
        let failing = false
        const { registry } = await injectedModernRegistry({ primitive: (text) => {
            if (failing && text.includes(BOOM)) throw new Error("injected count failure")
            return DISCRIMINATING_PRIMITIVE(text)
        } })
        const p = await start("modern", [50_003, 100_011], registry)
        armPostManagementBaseline(p.state, p.msgs, 100_019, 10)
        const fresh = await restart(p)
        assert.equal(fresh.accumulationNeedsDerive, true, "premise: rebuild pending")
        const LIMIT = 135_000
        fresh.contextAwareness.activated = true
        fresh.modelContextLimit = fresh.modelInputLimit = LIMIT
        fresh.contextAwareness.usableCapacity = LIMIT
        p.n++
        p.msgs.push(userMessage(p.sid, `w${p.n}`, p.n * 100,
            [{ id: `w${p.n}-text`, type: "text", text: `${BOOM} ${"growth ".repeat(3_000)}` }]))
        const c: any = deepCloneConfig(defaultConfig)
        c.manageNotification = "off"
        c.compactionAuto = false
        c.snapshots = "off"
        c.compactionReserved = 0
        c.contextAwareness.disabledAgents = []
        c.contextAwareness.mode = "optimize"
        c.contextAwareness.accumulationInterval.optimize = 500_000
        c.contextAwareness.thresholds = { advisory: 0, managementPhase: 90, critical: 99 }
        c.contextAwareness.overflowProtection = { enabled: true, safetyMargin: 2_000, operationalRoom: 4_000,
            deprioritizeBelowTokens: 100, maxWithheldOutputs: 16, reRunSafeTools: ["read"], excludedTools: ["read"] }
        failing = true
        accept(fresh, p.logger, [...p.msgs])
        assert.equal(fresh.accumulationNeedsDerive, true, "the real declined accounting step leaves entry work to do")
        const projection = projectOverflow(fresh, c, [...p.msgs], new Set())!
        const figure = projection.projected - projection.components.futureIcmInjection - projection.components.messageIdTags
        assert.ok(figure >= LIMIT * .9 && projection.projected <= projection.triggerThreshold,
            "the actual projection crosses capacity, not overflow")
        // Explicit input to the RETAINED ENTRY KERNEL, not a Native N publisher
        // or an O-count adoption. Native publication is separately exercised in
        // cp067-capacity-figure's actual A3/Core projections.
        fresh.nextRequestEstimate = { count: figure, currency: "r2-entry-kernel-fixture",
            requiresPValuation: false, imageMediaTokens: projection.components.imageMediaTokens }
        enterCapacityPhaseOnFigure(fresh, c, p.logger, false)
        const entry = p.logger.events.find((e: any) => e.message === "Management cycle entered")
        assert.equal(entry?.fields.source, "capacity-figure", "premise: the LATE entry fired, not accounting's")
        assert.equal(fresh.contextAwareness.lastTokenCount, 100_019, "premise: the declined step wrote no count")
        assert.equal(fresh.phaseReason, "capacity-threshold")
        assert.equal(fresh.accumulationNeedsDerive, false, "the entry cancels the pending rebuild")
        assert.equal(fresh.accumulationCounter, 0)
        assert.equal(fresh.accumulationAnchor, 100_019)
        assert.equal(savedAnchor(fresh), 100_019, "the save follows the zeroed counter, not the restored 50,011")
    })
})

describe("CP-ctx-068 R2 - awareness disabled (T9h)", () => {
    it("T9h: with awareness disabled the rebuild stays pending and a same-currency save keeps the anchor", async () => {
        const p = await start("legacy", [100_003, 150_017, 120_011])
        const fresh = await restart(p)
        const disabled: any = deepCloneConfig(defaultConfig)
        disabled.contextAwareness.enabled = false
        disabled.manageNotification = "off"
        for (const next of [false, true]) {
            // The new reading is recorded in the resumed process (a record made after the restore),
            // so R1's observed arm continues the saved currency; the first pass is the bound reading.
            const id = next ? push(p, 130_029) : null
            if (id !== null) await observe(fresh, id)
            updateContextUsage(fresh, disabled, p.logger, [...p.msgs], new Set(), false)
            preflightOverflowAccounting(fresh, disabled, p.logger, [...p.msgs])
            assert.equal(fresh.accumulationNeedsDerive, true, `${id ?? "same reading"}: the rebuild waits`)
            assert.equal(fresh.accumulationAnchor, 69_997)
            assert.equal(savedAnchor(fresh), 69_997, `${id ?? "same reading"}: the save keeps the anchor`)
        }
        const again = await restart(p, fresh)
        assert.equal(again.accumulationAnchor, 69_997)
        assert.equal(again.accumulationNeedsDerive, true)
    })
})

/** OpenCode's fork copy (`session.ts:985-1020`): fresh IDs, remapped parentID. */
function forkCopy(raw: readonly WithParts[]) {
    const copied = structuredClone(raw) as WithParts[]
    const messageIDMap: Record<string, string> = {}
    const partIDMap: Record<string, string> = {}
    for (const m of copied) messageIDMap[m.info.id] = `child-${m.info.id}`
    for (const m of copied) {
        m.info.id = messageIDMap[m.info.id]
        const info = m.info as any
        info.sessionID = `${info.sessionID}-child`
        if (info.parentID && messageIDMap[info.parentID]) info.parentID = messageIDMap[info.parentID]
        for (const part of m.parts as any[]) {
            partIDMap[part.id] = `child-${part.id}`
            part.id = partIDMap[part.id]
        }
    }
    const copiedCallIDs = copied.flatMap((m) => m.parts.flatMap((part: any) => (part.type === "tool" ? [part.callID] : [])))
    return { childRaw: copied, messageIDMap, partIDMap, copiedCallIDs }
}

describe("CP-ctx-068 Fork (T19)", () => {
    for (const kind of KINDS) {
        it(`T19 (${kind}): a full fork transfers an active hold and its reasoning carry; the child restores both`, async () => {
            const { createSessionForkedHandler } = await import("../lib/fork.js")
            const p = await start(kind, [50_003, 100_011])
            p.state.contextAwareness.overflowReasoningCarry = 321
            armPostManagementBaseline(p.state, p.msgs, 90_017, 9)
            assert.equal(p.state.contextAwareness.postManagementBaseline?.overflowReasoningCarry, 321, "premise")
            const targetSessionID = `${p.sid}-child`
            const copy = forkCopy(p.msgs)
            const client: any = { session: { messages: async ({ path }: any) =>
                ({ data: path.id === targetSessionID ? copy.childRaw : p.msgs }) } }
            await createSessionForkedHandler(client, new Map([[p.sid, p.state]]), p.logger)({
                sourceSessionID: p.sid, targetSessionID, messageIDMap: copy.messageIDMap,
                partIDMap: copy.partIDMap, copiedCallIDs: copy.copiedCallIDs })
            const child = createSessionState(p.state.ordinaryCounters)
            child.sessionId = targetSessionID
            assert.ok(await restoreFromPersistence(child, targetSessionID, p.logger, copy.childRaw), "premise: child sidecar")
            assert.equal(child.persistedStateUnreadable, null)
            assert.equal(child.ordinaryCounterEpoch, p.state.ordinaryCounterEpoch, "premise: the child keeps the epoch")
            const hold = child.contextAwareness.postManagementBaseline
            assert.equal(hold?.active, true, "the hold transferred and restored")
            assert.equal(hold?.baselineCount, 90_017)
            assert.equal(hold?.anchorMessageId, "child-a2")
            assert.equal(hold?.overflowReasoningCarry, 321, "its carry travels with it")
            assert.equal(child.contextAwareness.overflowReasoningCarry, 321)
            assert.equal(child.accumulationAnchor, undefined, "a fork starts its accumulation afresh")
        })
    }
})
