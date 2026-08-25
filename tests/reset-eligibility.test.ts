import { describe, it, before } from "node:test"
import assert from "node:assert/strict"

// ================================================================
// CP-036 §3 — the shared reset-eligibility predicate and capability resolver.
//
// R-1 is the defect these pin: today `handleReset()` gates every invocation on
// `resetNoticeShown` (`commands/reset.ts:58`) — a PRESENTATION record used as an
// authority token, which a restart even restores as one. The notice and the
// handler were two conditions that could disagree.
//
// Three properties carry the repair, and each is asserted with a control:
//   1. ONE definition, so notice and handler cannot drift (DD-1).
//   2. The latch grants and denies NOTHING (DD-2).
//   3. Evaluation is PURE — an ineligible invocation mutates nothing (§3.3).
// ================================================================

let createSessionState: any
let defaultConfig: any
let deepCloneConfig: any
let evaluateResetEligibility: any
let resolveManagementCapabilities: any
let resolveQueueDiagnostic: any

before(async () => {
    ;({ createSessionState } = await import("../lib/state/state.js"))
    ;({ defaultConfig, deepCloneConfig } = await import("../lib/config.js"))
    ;({ evaluateResetEligibility, resolveManagementCapabilities, resolveQueueDiagnostic } =
        await import("../lib/state/reset-eligibility.js"))
})

/** Structural snapshot that survives Map/Set — `JSON.stringify` alone drops both. */
const snapshot = (value: unknown): string =>
    JSON.stringify(value, (_k, v) => {
        if (v instanceof Map) return { __map: [...v.entries()] }
        if (v instanceof Set) return { __set: [...v] }
        return v
    })

function cfg(): any {
    const c = deepCloneConfig(defaultConfig)
    c.contextAwareness.enabled = true
    c.contextAwareness.reset.enabled = true
    c.tools.prune.permission = "allow"
    c.tools.distill.permission = "allow"
    c.tools.compress.permission = "allow"
    c.hostPermissions = { agentToolPermissions: new Map() }
    return c
}

/** A session that satisfies every conjunct in §3.1 — the eligible baseline. */
function eligibleState(): any {
    const state = createSessionState()
    state.sessionId = "ses_elig"
    state.contextAwareness.activated = true
    state.capacityManagementOccurred = true
    state.resetActive = false
    state.cooldownPending = false
    state.stagedOps = []
    return state
}

const verdict = (state: any, config: any) =>
    evaluateResetEligibility(state, config, resolveManagementCapabilities(state, config))

describe("CP-036 §3.1 — the predicate", () => {
    it("CONTROL: the baseline fixture is ELIGIBLE", () => {
        // Without this every rejection assertion below could pass because the fixture was
        // never capable of being eligible in the first place.
        assert.deepEqual(verdict(eligibleState(), cfg()), { eligible: true })
    })

    it("each conjunct, alone, rejects with its own code", () => {
        const cases: Array<[string, (s: any, c: any) => void]> = [
            ["reset-disabled", (_s, c) => (c.contextAwareness.reset.enabled = false)],
            ["context-awareness-disabled", (_s, c) => (c.contextAwareness.enabled = false)],
            ["not-activated", (s) => (s.contextAwareness.activated = false)],
            ["capacity-management-required", (s) => (s.capacityManagementOccurred = false)],
            ["already-active", (s) => (s.resetActive = true)],
            ["cooldown-pending", (s) => (s.cooldownPending = true)],
            ["queue-not-empty", (s) => s.stagedOps.push({ tool: "prune", plannedDelta: -10 })],
            [
                "no-usable-management-path",
                (_s, c) => {
                    c.tools.prune.permission = "deny"
                    c.tools.distill.permission = "deny"
                    c.tools.compress.permission = "deny"
                },
            ],
        ]
        for (const [code, mutate] of cases) {
            const state = eligibleState()
            const config = cfg()
            mutate(state, config)
            assert.equal(verdict(state, config).eligible, false, `${code}: expected rejection`)
            assert.equal(verdict(state, config).code, code)
        }
    })

    it("§3.2 precedence: with EVERY condition failing, the first in listing order wins", () => {
        // Peel one condition at a time off an all-failing state and assert the reported code
        // walks the documented order exactly. A single-failure matrix cannot detect an
        // ordering defect; this is what discriminates.
        const order = [
            "reset-disabled",
            "context-awareness-disabled",
            "not-activated",
            "capacity-management-required",
            "already-active",
            "cooldown-pending",
            "queue-not-empty",
            "no-usable-management-path",
        ]
        const state = eligibleState()
        const config = cfg()
        // Make everything fail at once.
        config.contextAwareness.reset.enabled = false
        config.contextAwareness.enabled = false
        state.contextAwareness.activated = false
        state.capacityManagementOccurred = false
        state.resetActive = true
        state.cooldownPending = true
        state.stagedOps.push({ tool: "prune", plannedDelta: -10 })
        config.tools.prune.permission = "deny"
        config.tools.distill.permission = "deny"
        config.tools.compress.permission = "deny"

        const repair: Array<() => void> = [
            () => (config.contextAwareness.reset.enabled = true),
            () => (config.contextAwareness.enabled = true),
            () => (state.contextAwareness.activated = true),
            () => (state.capacityManagementOccurred = true),
            () => (state.resetActive = false),
            () => (state.cooldownPending = false),
            () => (state.stagedOps.length = 0),
            () => {
                config.tools.prune.permission = "allow"
                config.tools.distill.permission = "allow"
                config.tools.compress.permission = "allow"
            },
        ]

        for (let i = 0; i < order.length; i++) {
            assert.equal(verdict(state, config).code, order[i], `precedence step ${i}`)
            repair[i]()
        }
        assert.deepEqual(verdict(state, config), { eligible: true }, "all repaired → eligible")
    })

    it("the notice latch grants and denies NOTHING (DD-2)", () => {
        for (const latch of [true, false]) {
            const eligible = eligibleState()
            eligible.resetNoticeShown = latch
            assert.deepEqual(
                verdict(eligible, cfg()),
                { eligible: true },
                `latch=${latch} must not deny an otherwise-eligible reset`,
            )

            // The half that matters most: a shown notice must not CREATE authority. This is
            // R-1 exactly — a restart restoring the latch used to be enough to enter.
            const ineligible = eligibleState()
            ineligible.resetNoticeShown = latch
            ineligible.capacityManagementOccurred = false
            assert.equal(
                verdict(ineligible, cfg()).code,
                "capacity-management-required",
                `latch=${latch} must not grant authority`,
            )
        }
    })

    it("evaluation is PURE — neither state nor config is mutated, on any path", () => {
        const paths: Array<[string, (s: any, c: any) => void]> = [
            ["eligible", () => {}],
            ["not-activated", (s) => (s.contextAwareness.activated = false)],
            ["queue-not-empty", (s) => s.stagedOps.push({ tool: "compress", plannedDelta: 5 })],
            ["reset-disabled", (_s, c) => (c.contextAwareness.reset.enabled = false)],
        ]
        for (const [name, mutate] of paths) {
            const state = eligibleState()
            const config = cfg()
            mutate(state, config)
            const beforeState = snapshot(state)
            const beforeConfig = snapshot(config)

            evaluateResetEligibility(state, config, resolveManagementCapabilities(state, config))

            assert.equal(snapshot(state), beforeState, `${name}: state mutated`)
            assert.equal(snapshot(config), beforeConfig, `${name}: config mutated`)
            // §3.3 names persistence dirtiness explicitly — a rejection must not mark the
            // session dirty, or a refused command would still cause a sidecar write.
            assert.equal(state.persistPending, false, `${name}: persistence marked dirty`)
        }
    })

    it("`activated` is required and never set by the predicate (§1.2 reset does not self-activate)", () => {
        const state = eligibleState()
        state.contextAwareness.activated = false
        assert.equal(verdict(state, cfg()).code, "not-activated")
        assert.equal(state.contextAwareness.activated, false, "predicate must not activate")
    })

    it("`cyclicTriggerCount` is cadence only and never reaches the predicate (DD-13)", () => {
        for (const count of [0, 1, 99]) {
            const config = cfg()
            config.contextAwareness.reset.cyclicTriggerCount = count
            assert.deepEqual(
                verdict(eligibleState(), config),
                { eligible: true },
                `cyclicTriggerCount=${count} must not affect authority`,
            )
        }
    })
})

describe("CP-036 §3.3 / DD-19 — tri-state queue diagnostic", () => {
    it("op count is always truthful; the delta renders only from an authoritative plan", () => {
        const state = eligibleState()
        state.stagedOps = [
            { tool: "prune", plannedDelta: -100 },
            { tool: "compress", plannedDelta: -250 },
        ]

        // Valid plan → the total is authoritative and reported.
        state.composedPlan = { valid: true, empty: false, displaySummaries: ["a"] }
        assert.deepEqual(resolveQueueDiagnostic(state), { opCount: 2, plannedDelta: -350 })

        // Invalid plan → errors without effects. The delta is WITHHELD, never fabricated,
        // and the op count stays truthful.
        state.composedPlan = { valid: false, errors: [{ kind: "x" }], displaySummaries: [] }
        const invalid = resolveQueueDiagnostic(state)
        assert.equal(invalid.opCount, 2, "op count must remain truthful")
        assert.equal(invalid.plannedDelta, undefined, "no fabricated total from an invalid plan")
    })

    it("the rejection payload carries the same tri-state", () => {
        const state = eligibleState()
        state.stagedOps = [{ tool: "prune", plannedDelta: -42 }]

        state.composedPlan = { valid: true, empty: false, displaySummaries: ["a"] }
        const withTotal = verdict(state, cfg())
        assert.equal(withTotal.code, "queue-not-empty")
        assert.equal(withTotal.queueOpCount, 1)
        assert.equal(withTotal.queuePlannedDelta, -42)

        state.composedPlan = { valid: false, errors: [{ kind: "x" }], displaySummaries: [] }
        const withoutTotal = verdict(state, cfg())
        assert.equal(withoutTotal.queueOpCount, 1)
        assert.ok(
            !("queuePlannedDelta" in withoutTotal),
            "the key must be ABSENT, not undefined-valued — E.13 branches on its presence",
        )
    })
})

describe("CP-036 §3.1 change 20 — the shared capability resolver", () => {
    it("config deny removes a stage tool; all three denied removes the path", () => {
        const config = cfg()
        config.tools.prune.permission = "deny"
        const caps = resolveManagementCapabilities(eligibleState(), config)
        assert.equal(caps.prune, false)
        assert.equal(caps.anyStageTool, true, "distill/compress still usable")
        assert.equal(caps.hasUsableManagementAndExecutePath, true)

        config.tools.distill.permission = "deny"
        config.tools.compress.permission = "deny"
        const none = resolveManagementCapabilities(eligibleState(), config)
        assert.equal(none.anyStageTool, false)
        assert.equal(none.execute, false, "execute is not registered when no stage tool is enabled")
        assert.equal(none.hasUsableManagementAndExecutePath, false)
    })

    it("per-agent host deny is honored, and uses the tool's REGISTERED name", () => {
        const state = eligibleState()
        state.agentName = "restricted"
        const config = cfg()
        // The distill tool registers as `extract-distill` — denying `distill` must do nothing.
        config.hostPermissions.agentToolPermissions.set("restricted", { deny: ["distill"] })
        assert.equal(resolveManagementCapabilities(state, config).distill, true, "wrong name must not match")

        config.hostPermissions.agentToolPermissions.set("restricted", { deny: ["extract-distill"] })
        assert.equal(resolveManagementCapabilities(state, config).distill, false)

        // A different agent is unaffected — the deny is per-agent, not global.
        const other = eligibleState()
        other.agentName = "unrestricted"
        assert.equal(resolveManagementCapabilities(other, config).distill, true)
    })

    it("host-denying execute-management alone closes the path (the registration asymmetry)", () => {
        // ICM registers `execute-management` at plugin init on config-only grounds
        // (index.ts:226-229) — registration cannot see per-agent permissions. So a host deny
        // that leaves every stage tool usable must still close the path: the agent could
        // stage and then have no way to apply.
        const state = eligibleState()
        state.agentName = "no-exec"
        const config = cfg()
        config.hostPermissions.agentToolPermissions.set("no-exec", { deny: ["execute-management"] })

        const caps = resolveManagementCapabilities(state, config)
        assert.equal(caps.anyStageTool, true, "staging is still possible")
        assert.equal(caps.execute, false)
        assert.equal(caps.hasUsableManagementAndExecutePath, false, "stage-without-execute is not a path")
        assert.equal(evaluateResetEligibility(state, config, caps).code, "no-usable-management-path")
    })

    it("matches the injection site it replaces, for the same inputs", () => {
        // Equivalence with `inject.ts:844-847`'s inline booleans, which this resolver exists
        // to single-home. If these diverge, notice/handler/prompt drift returns.
        const state = eligibleState()
        state.agentName = "a1"
        const config = cfg()
        config.tools.compress.permission = "deny"
        config.hostPermissions.agentToolPermissions.set("a1", { deny: ["prune"] })

        const agentPerms = config.hostPermissions.agentToolPermissions.get("a1")
        const hostDenies = (t: string) => agentPerms?.deny?.includes(t) ?? false
        const inlinePrune = config.tools.prune.permission !== "deny" && !hostDenies("prune")
        const inlineDistill = config.tools.distill.permission !== "deny" && !hostDenies("extract-distill")
        const inlineCompress = config.tools.compress.permission !== "deny" && !hostDenies("compress")

        const caps = resolveManagementCapabilities(state, config)
        assert.equal(caps.prune, inlinePrune)
        assert.equal(caps.distill, inlineDistill)
        assert.equal(caps.compress, inlineCompress)
        assert.equal(caps.anyStageTool, inlinePrune || inlineDistill || inlineCompress)
    })
})
