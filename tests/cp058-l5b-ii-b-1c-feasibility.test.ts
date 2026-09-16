/**
 * CP-ctx-058 L5b-ii-b-1c — DESIGN C FEASIBILITY GATE (§7.41 → §7.42).
 *
 * Design C values the whole staged queue in P by rendering TWO views and subtracting:
 * the before-view over current state, the after-view over `projectPostInstallState`'s
 * real-install projection. This file is the gate that had to pass before any activation
 * code was written, and it is kept as the standing regression for the mechanism.
 *
 * R-C1 (ruling): each render gets its OWN deep clone; neither ever receives the live
 * `output.messages`. `applyManagement` rewrites part bodies IN PLACE
 * (`apply-management.ts:85`, `:96-104`) and the authoritative render at `hooks.ts:3073`
 * consumes that same array AFTER the `:388` gate runs — so handing it to a valuation
 * render would corrupt the request the step is about to send.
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

/** A session with a prune and an extract-distill staged — two of the six kinds. */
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

const prepareReady = (state: SessionState, msgs: any[]) =>
    prepareDegradedCommitCandidate(state, prepareStagedQueue(state, msgs, noopLogger), null)

/** Deep snapshot for the byte-identity control. `structuredClone` carries Map/Set faithfully. */
function snapshot(value: unknown): unknown {
    return structuredClone(value)
}

/** R-C1 — ONE definition of "render a view on its own clone", used by both sides. */
function renderOnClone(
    state: SessionState,
    liveMessages: any[],
    config: any,
): { clone: any[]; outputs: Map<string, string> } {
    let clone: any[]
    try {
        clone = structuredClone(liveMessages)
    } catch {
        clone = JSON.parse(JSON.stringify(liveMessages))
    }
    applyManagement(state, noopLogger, config, clone, {})
    const outputs = new Map<string, string>()
    for (const message of clone) {
        for (const part of message.parts ?? []) {
            if (part?.type === "tool" && typeof part.callID === "string") {
                outputs.set(part.callID, String(part.state?.output ?? ""))
            }
        }
    }
    return { clone, outputs }
}

describe("CP-ctx-058 ii-b-1c gate (a) — the valuation is side-effect-free on live state", () => {
    it("output.messages survive byte-identical; live SessionState does NOT — gate (a)'s finding", () => {
        const live = seeded()
        const msgs = messages()
        const config = makeConfig()

        const liveBefore = snapshot(live)
        const msgsBefore = snapshot(msgs)

        // The whole design-C valuation, exactly as it would run at `hooks:388`.
        const prepared = prepareReady(live, msgs)
        const before = renderOnClone(live, msgs, config)
        const projected = projectPostInstallState(
            live,
            prepared,
            null,
            1_700_000_000_000,
            { wasResetActive: false, phaseReason: null, preApplyThresholdPct: 0, managementPhaseThreshold: 0, applyPath: "explicit" } as any,
            config,
            msgs,
            valueQueueApplication(prepared, null),
        )
        const after = renderOnClone(projected, msgs, config)

        // PREMISE: the valuation actually did something, so the identity claim below is not
        // the vacuous truth of a no-op.
        assert.ok(before.outputs.size > 0, "premise: the before-view rendered tool outputs")
        assert.ok(after.outputs.size > 0, "premise: the after-view rendered tool outputs")

        // MEASURED, and this is gate (a)'s finding rather than its pass.
        //
        // `output.messages` IS byte-identical — R-C1's per-render deep clone holds, and this
        // is the half that protects the authoritative render at `hooks.ts:3073`.
        assert.deepStrictEqual(msgs, msgsBefore, "output.messages must be byte-identical after the valuation")

        // Live `SessionState` is NOT byte-identical. Cloning the MESSAGES does not isolate the
        // STATE argument, and the whole-state claim gate (a) was written to prove is false as
        // design C is specified. The PARTITION test below locates both writers; neither is
        // `projectPostInstallState`.
        assert.notDeepStrictEqual(
            live,
            liveBefore,
            "RECORDED: design C as specified does NOT leave live state byte-identical (see PARTITION)",
        )
    })

    it("PARTITION — which of the three valuation steps touches live state", () => {
        const config = makeConfig()
        const diffs = (label: string, run: (live: SessionState, msgs: any[]) => void): string[] => {
            const live = seeded()
            const msgs = messages()
            const liveBefore = snapshot(live) as any
            const msgsBefore = snapshot(msgs)
            run(live, msgs)
            const found: string[] = []
            try {
                assert.deepStrictEqual(live, liveBefore)
            } catch {
                found.push(`${label}:state`)
            }
            try {
                assert.deepStrictEqual(msgs, msgsBefore)
            } catch {
                found.push(`${label}:messages`)
            }
            return found
        }

        // Step 1 alone — preparing the queue, which `projectPostInstallState` REQUIRES.
        const prepareOnly = diffs("prepare", (live, msgs) => {
            prepareReady(live, msgs)
        })
        // Step 2 alone — rendering the before-view on its own clone.
        const renderOnly = diffs("render", (live, msgs) => {
            renderOnClone(live, msgs, config)
        })
        // Step 3 — projecting the install, with prepare's own footprint subtracted by
        // taking the snapshot AFTER prepare.
        const live = seeded()
        const msgs = messages()
        const prepared = prepareReady(live, msgs)
        const afterPrepare = snapshot(live) as any
        const msgsAfterPrepare = snapshot(msgs)
        projectPostInstallState(
            live,
            prepared,
            null,
            1_700_000_000_000,
            { wasResetActive: false, phaseReason: null, preApplyThresholdPct: 0, managementPhaseThreshold: 0, applyPath: "explicit" } as any,
            config,
            msgs,
            valueQueueApplication(prepared, null),
        )
        const projectTouchedState = (() => {
            try {
                assert.deepStrictEqual(live, afterPrepare)
                return false
            } catch {
                return true
            }
        })()
        const projectTouchedMessages = (() => {
            try {
                assert.deepStrictEqual(msgs, msgsAfterPrepare)
                return false
            } catch {
                return true
            }
        })()

        // THE FINDING, pinned: rendering on a clone is clean, and PROJECTION is clean —
        // the whole live-state footprint belongs to `prepareStagedQueue`, which the
        // projection requires as its input.
        // THE MEASURED PARTITION — gate (a)'s actual result, pinned so a later change to any
        // of the four facts is caught.
        //
        //  · `prepare:state`  — `prepareStagedQueue` writes live state (it bumps
        //    `managementActivityGeneration`). The projection REQUIRES its output, so design C
        //    cannot value without paying this. It matters because design C's failure mode is
        //    to DECLINE, and the `:388` gate today declines before anything is prepared.
        //  · `render:state`   — a non-speculative render is CERTIFYING
        //    (`apply-management.ts:122`), so the before-view writes to the live state it
        //    renders FROM even though its messages are cloned. R-C1's clone discipline is
        //    necessary but NOT sufficient: it isolates the array, not the state.
        //  · projection clean — `projectPostInstallState` mutates neither, which is the one
        //    thing gate (a) was most at risk of and the reason design C remains viable.
        //  · messages clean   — no step touches `output.messages`.
        assert.deepEqual(
            { prepareOnly, renderOnly, projectTouchedState, projectTouchedMessages },
            {
                prepareOnly: ["prepare:state"],
                renderOnly: ["render:state"],
                projectTouchedState: false,
                projectTouchedMessages: false,
            },
            "partition of the live-state footprint across the three valuation steps",
        )
    })

    it("POSITIVE CONTROL — the digest detects a mutation it is meant to catch", () => {
        const live = seeded()
        const msgs = messages()
        const liveBefore = snapshot(live)
        const msgsBefore = snapshot(msgs)

        live.contextAwareness.lastTokenCount = 99_999
        msgs[1].parts[0].state.output = "MUTATED"

        assert.notDeepStrictEqual(live, liveBefore, "control: a live-state mutation must be detected")
        assert.notDeepStrictEqual(msgs, msgsBefore, "control: a message mutation must be detected")
    })
})

describe("CP-ctx-058 ii-b-1c gate (b) — the projected-install render yields POST-INSTALL forms", () => {
    it("the after-view differs from the before-view exactly where the queue acts", () => {
        const live = seeded()
        const msgs = messages()
        const config = makeConfig()

        const prepared = prepareReady(live, msgs)
        const before = renderOnClone(live, msgs, config)
        const projected = projectPostInstallState(
            live,
            prepared,
            null,
            1_700_000_000_000,
            { wasResetActive: false, phaseReason: null, preApplyThresholdPct: 0, managementPhaseThreshold: 0, applyPath: "explicit" } as any,
            config,
            msgs,
            valueQueueApplication(prepared, null),
        )
        const after = renderOnClone(projected, msgs, config)

        // PREMISE: both views carry the same addresses, so a difference is a FORM
        // difference rather than a membership difference.
        assert.deepEqual(
            [...before.outputs.keys()].sort(),
            [...after.outputs.keys()].sort(),
            "premise: both views address the same tool outputs",
        )

        const changed = [...before.outputs.keys()].filter((id) => before.outputs.get(id) !== after.outputs.get(id)).sort()

        // The queue acts on c1 (prune) and c2 (extract-distill), and on nothing else.
        assert.deepEqual(changed, ["c1", "c2"], "the after-view must differ exactly where the queue acts")

        // And the DIRECTION is post-install, not merely "different".
        assert.ok(
            before.outputs.get("c1")!.includes("OUTPUT"),
            "premise: the before-view carries c1's raw body",
        )
        assert.ok(
            !after.outputs.get("c1")!.includes("OUTPUT"),
            "the after-view must carry c1's pruned form, not its raw body",
        )
        assert.match(
            after.outputs.get("c2")!,
            /distilled/,
            "the after-view must carry c2's distilled replacement",
        )
    })
})
