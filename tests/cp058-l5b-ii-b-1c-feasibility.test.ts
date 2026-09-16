/**
 * CP-ctx-058 L5b-ii-b-1c — DESIGN C FEASIBILITY GATE (§7.41 → §7.42 → §7.43).
 *
 * Design C values the whole staged queue in P by rendering TWO views and subtracting: the
 * before-view over current state, the after-view over `projectPostInstallState`'s real-install
 * projection.
 *
 * R-C1 — each render gets its own deep MESSAGE clone; neither ever receives the live
 * `output.messages`. `applyManagement` rewrites part bodies IN PLACE (`apply-management.ts:85`,
 * `:96-104`) and the authoritative render at `hooks.ts:3073` consumes that same array AFTER the
 * `:388` gate runs, so handing it over would corrupt the request the step is about to send.
 *
 * R-C4 — the before-view also renders over a CLONED STATE. §7.42 measured that cloning only the
 * messages leaves the state argument live, and a non-speculative render is CERTIFYING
 * (`apply-management.ts:122`), so the before-view wrote to the live state it rendered FROM.
 *
 * R-C5 — the whole valuation phase runs against clones: clone → prepare on the clone → project
 * on the clone → both renders on clones. Only on success does the caller run the existing live
 * path. On DECLINE nothing live has moved, so `managementActivityGeneration` cannot record an
 * event that did not happen.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { tmpdir } from "os"

process.env.XDG_DATA_HOME = join(tmpdir(), `icm-ii-b-1c-${process.pid}-${Date.now()}`)

import { createTestSessionState as createSessionState, TEST_ORDINARY_READING } from "./ordinary-epoch-fixture.js"
import {
    stageOperation,
    prepareStagedQueue,
    prepareDegradedCommitCandidate,
    valueQueueApplication,
} from "../lib/state/staged-queue.js"
import { projectPostInstallState } from "../lib/tools/execute.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import type { SessionState } from "../lib/state/types.js"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function makeConfig(): any {
    return {
        manageNotification: "detailed",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        contextAwareness: { enabled: true, hardFloor: { enabled: true, retentionPct: 0.5 }, stepProtection: 0 },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
    }
}

function toolPart(callID: string, output = "OUTPUT ".repeat(60)): any {
    return {
        type: "tool",
        callID,
        tool: "read",
        state: { status: "completed", input: { filePath: `${callID}.txt` }, output },
    }
}

function messages(): any[] {
    return [
        { info: { id: "u1", role: "user", time: { created: 100 } }, parts: [{ type: "text", text: "do it" }] },
        {
            info: {
                id: "a1",
                role: "assistant",
                providerID: TEST_ORDINARY_READING.providerId,
                modelID: TEST_ORDINARY_READING.modelId,
                time: { created: 200 },
                tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [toolPart("c1"), toolPart("c2"), { type: "step-finish", id: "sf1" }],
        },
    ]
}

/** A session with a sync prune (`c1`) and a sync extract-distill (`c2`) staged. */
function seeded(): SessionState {
    const state = createSessionState()
    state.sessionId = "ses_iib1c"
    state.modelContextLimit = 200_000
    state.contextAwareness.lastTokenCount = 50_000
    state.contextAwareness.lastUsagePct = 25
    state.contextAwareness.managementPhaseActive = true

    stageOperation(state, {
        tool: "prune",
        callIDs: ["c1"],
        plannedDelta: 400,
        origins: new Map(),
    } as any)
    stageOperation(state, {
        tool: "extract-distill",
        callID: "c2",
        replacementText: "distilled",
        originalTokens: 500,
        replacementTokens: 20,
        plannedDelta: 480,
        origins: new Map(),
    } as any)
    return state
}

/** Deep snapshot for the byte-identity control. `structuredClone` carries Map/Set faithfully. */
function snapshot(value: unknown): unknown {
    return structuredClone(value)
}

/**
 * R-C4/R-C5's state clone — SELECTIVE, not `structuredClone`.
 *
 * MEASURED (§7.43): a naive `structuredClone(state)` cannot run the valuation. It drops
 * `ordinaryCounters`, and even a faithful structural copy would break accounting, because that
 * registry's OBJECT IDENTITY is load-bearing — `ordinary-accounting.ts:273`/`:281` compare
 * against `state.ordinaryCounters.legacy` with `===`, and `:277-280` records that a mismatched
 * identity makes the common path throw rather than return its count.
 *
 * This mirrors `projectPostInstallState`'s own spread (`execute.ts:698-726`), which carries
 * `ordinaryCounters` BY REFERENCE for exactly that reason, and additionally copies the mutable
 * containers `prepareStagedQueue` and the render write to. The L5a hazard applies in both
 * directions: too shallow and the valuation writes through to live state, too deep and it
 * severs the references the machinery needs.
 */
function cloneStateForValuation(state: SessionState): SessionState {
    return {
        ...state,
        // BY REFERENCE, deliberately — identity is load-bearing (see docblock).
        ordinaryCounters: state.ordinaryCounters,
        manage: {
            ...state.manage,
            regionRevisions: { ...state.manage.regionRevisions },
            regionEvidence: { ...state.manage.regionEvidence },
        },
        outputAuthority: structuredClone(state.outputAuthority),
        stats: { ...state.stats },
        contextAwareness: { ...state.contextAwareness },
        ordinaryCounterpart: {
            current: state.ordinaryCounterpart.current ? { ...state.ordinaryCounterpart.current } : null,
            baseline: state.ordinaryCounterpart.baseline ? { ...state.ordinaryCounterpart.baseline } : null,
        },
        stagedOps: [...state.stagedOps],
        stagedPrimaryTargets: new Set(state.stagedPrimaryTargets),
        manageableIdMap: new Map(state.manageableIdMap),
        toolParameters: new Map(state.toolParameters),
        // MEASURED: `applyManagement` assigns `state.overflowBoundEffects.suppressionCharge`
        // (`apply-management.ts:160`), so an uncloned reference lets the valuation's own render
        // write through to live state — and it writes to the very record the P valuation is
        // ABOUT, since the transaction lives here. Shallow, not deep, for the same reason
        // `ordinaryCounters` is by-reference: `currency.profile` carries identity semantics.
        overflowBoundEffects: state.overflowBoundEffects
            ? {
                  ...state.overflowBoundEffects,
                  transaction: state.overflowBoundEffects.transaction
                      ? { ...state.overflowBoundEffects.transaction }
                      : state.overflowBoundEffects.transaction,
              }
            : state.overflowBoundEffects,
    } as SessionState
}

function cloneMessages(liveMessages: any[]): any[] {
    try {
        return structuredClone(liveMessages)
    } catch {
        return JSON.parse(JSON.stringify(liveMessages))
    }
}

/** R-C1/R-C4 — ONE definition of "render a view on its own clones", used by both sides. */
function renderView(state: SessionState, messageClone: any[], config: any): Map<string, string> {
    applyManagement(state, noopLogger, config, messageClone, {})
    const outputs = new Map<string, string>()
    for (const message of messageClone) {
        for (const part of message.parts ?? []) {
            if (part?.type === "tool" && typeof part.callID === "string") {
                outputs.set(part.callID, String(part.state?.output ?? ""))
            }
        }
    }
    return outputs
}

const EVIDENCE = {
    wasResetActive: false,
    phaseReason: null,
    preApplyThresholdPct: 0,
    managementPhaseThreshold: 0,
    applyPath: "explicit",
} as any

/**
 * R-C5 — THE WHOLE VALUATION PHASE, against clones only.
 *
 * `shareValuationState` selects the clone budget under test: when true the before-view renders
 * over the SAME clone prepare/project used (three clones — R-C5's figure); when false it gets
 * its own (four). Whether sharing is safe is MEASURED below, not assumed, because the
 * before-view's certification writes to the state it renders over.
 */
function valueOnClones(
    live: SessionState,
    liveMessages: any[],
    config: any,
    shareValuationState = true,
): { before: Map<string, string>; after: Map<string, string>; clones: number } {
    let clones = 0
    const vstate = cloneStateForValuation(live)
    clones++

    let beforeState = vstate
    if (!shareValuationState) {
        beforeState = cloneStateForValuation(live)
        clones++
    }
    const beforeMsgs = cloneMessages(liveMessages)
    clones++
    const before = renderView(beforeState, beforeMsgs, config)

    const prepared = prepareDegradedCommitCandidate(
        vstate,
        prepareStagedQueue(vstate, liveMessages, noopLogger),
        null,
    )
    const projected = projectPostInstallState(
        vstate,
        prepared,
        null,
        1_700_000_000_000,
        EVIDENCE,
        config,
        liveMessages,
        valueQueueApplication(prepared, null),
    )
    const afterMsgs = cloneMessages(liveMessages)
    clones++
    const after = renderView(projected, afterMsgs, config)

    return { before, after, clones }
}

describe("CP-ctx-058 ii-b-1c gate (a) — R-C5: the valuation phase never touches live state", () => {
    for (const outcome of ["success", "decline"] as const) {
        it(`live SessionState and output.messages are byte-identical across the whole valuation — ${outcome}`, () => {
            const live = seeded()
            const msgs = messages()
            const config = makeConfig()
            const liveBefore = snapshot(live)
            const msgsBefore = snapshot(msgs)

            const valued = valueOnClones(live, msgs, config)

            // PREMISE: the valuation did real work, so byte-identity is not a no-op's truth.
            assert.ok(valued.before.size > 0, "premise: the before-view rendered tool outputs")
            assert.ok(valued.after.size > 0, "premise: the after-view rendered tool outputs")

            // DECLINE stops here and nothing live runs; SUCCESS runs the live path AFTER this
            // point. Either way, at the moment the valuation hands back its figure live state
            // must be untouched — which is exactly what R-C5 buys over §7.42's measurement.
            assert.deepStrictEqual(live, liveBefore, `${outcome}: live SessionState must be byte-identical`)
            assert.deepStrictEqual(msgs, msgsBefore, `${outcome}: output.messages must be byte-identical`)
        })
    }

    it("POSITIVE CONTROL — the digest detects the mutations it is meant to catch", () => {
        const live = seeded()
        const msgs = messages()
        const liveBefore = snapshot(live)
        const msgsBefore = snapshot(msgs)

        live.contextAwareness.lastTokenCount = 99_999
        msgs[1].parts[0].state.output = "MUTATED"

        assert.notDeepStrictEqual(live, liveBefore, "control: a live-state mutation must be detected")
        assert.notDeepStrictEqual(msgs, msgsBefore, "control: a message mutation must be detected")
    })

    it("CLONE BUDGET — sharing the valuation state clone with the before-view is safe", () => {
        const config = makeConfig()
        const shared = valueOnClones(seeded(), messages(), config, true)
        const separate = valueOnClones(seeded(), messages(), config, false)

        // PREMISE: the runs produced non-trivial views, so the comparison is real.
        assert.ok(shared.before.size > 0 && shared.after.size > 0, "premise: shared run produced both views")

        // MEASURED: the before-view's certification writes to the state it renders over, so
        // sharing that clone with prepare/project is safe only if neither view is perturbed.
        assert.deepEqual(
            [...shared.after.entries()].sort(),
            [...separate.after.entries()].sort(),
            "sharing the valuation state clone must not perturb the after-view",
        )
        assert.deepEqual(
            [...shared.before.entries()].sort(),
            [...separate.before.entries()].sort(),
            "sharing the valuation state clone must not perturb the before-view",
        )
        assert.equal(shared.clones, 3, "R-C5's clone budget: one state clone + two message clones")
        assert.equal(separate.clones, 4, "the unshared budget, for contrast")
    })
})

describe("CP-ctx-058 ii-b-1c gate (c) — the cost unit, measured", () => {
    it("three clones + two renders + two counts on a scaled view", () => {
        // A SCALED view, and its shape is stated rather than implied: 120 assistant messages
        // each carrying 4 tool outputs of ~2.4 KB, i.e. 480 manageable outputs over ~1.2 MB of
        // presented body. That is the order of a large real session; it is synthesized rather
        // than captured, so read the number as an order-of-magnitude cost, not a benchmark.
        const big: any[] = [{ info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "go" }] }]
        for (let m = 0; m < 120; m++) {
            const parts: any[] = []
            for (let p = 0; p < 4; p++) parts.push(toolPart(`m${m}p${p}`, "BODY ".repeat(480)))
            parts.push({ type: "step-finish", id: `sf${m}` })
            big.push({
                info: {
                    id: `a${m}`,
                    role: "assistant",
                    providerID: TEST_ORDINARY_READING.providerId,
                    modelID: TEST_ORDINARY_READING.modelId,
                    time: { created: 100 + m },
                    tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
                },
                parts,
            })
        }

        const live = seeded()
        const config = makeConfig()

        // PREMISE: the view is the size claimed, so the timing describes that workload.
        const outputCount = big.reduce((n, msg) => n + (msg.parts ?? []).filter((x: any) => x?.type === "tool").length, 0)
        assert.equal(outputCount, 480, "premise: the scaled view carries the stated output count")

        const started = process.hrtime.bigint()
        const valued = valueOnClones(live, big, config)
        const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6

        assert.equal(valued.clones, 3, "the measured clone budget")
        assert.ok(valued.before.size >= 480, "premise: the before-view rendered the whole view")

        // The GATE is that the unit is bounded and attributable, not a fixed millisecond
        // budget — a threshold here would be a machine-speed assertion, which is not a
        // property of the design. The number is reported in 7.43.
        assert.ok(
            elapsedMs < 60_000,
            `cost unit must be bounded; measured ${elapsedMs.toFixed(1)} ms for 3 clones + 2 renders over ${outputCount} outputs`,
        )
        console.log(`[gate c] ${elapsedMs.toFixed(1)} ms — 3 clones + 2 renders, ${outputCount} outputs`)
    })
})

describe("CP-ctx-058 ii-b-1c gate (b) — the projected-install render yields POST-INSTALL forms", () => {
    it("sync prune + sync extract-distill: the after-view differs exactly where the queue acts", () => {
        const live = seeded()
        const msgs = messages()
        const { before, after } = valueOnClones(live, msgs, makeConfig())

        // PREMISE: both views carry the same addresses, so a difference is a FORM difference
        // rather than a membership difference.
        assert.deepEqual(
            [...before.keys()].sort(),
            [...after.keys()].sort(),
            "premise: both views address the same tool outputs",
        )

        const changed = [...before.keys()].filter((id) => before.get(id) !== after.get(id)).sort()
        assert.deepEqual(changed, ["c1", "c2"], "the after-view must differ exactly where the queue acts")

        // And the DIRECTION is post-install, not merely "different".
        assert.ok(before.get("c1")!.includes("OUTPUT"), "premise: the before-view carries c1's raw body")
        assert.ok(!after.get("c1")!.includes("OUTPUT"), "the after-view must carry c1's pruned form")
        assert.match(after.get("c2")!, /distilled/, "the after-view must carry c2's distilled replacement")
    })
})
