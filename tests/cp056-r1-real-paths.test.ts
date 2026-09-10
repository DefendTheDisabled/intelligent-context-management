import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import { executePruneOperation } from "../lib/tools/prune-shared.js"
import { createDistillTool } from "../lib/tools/distill.js"
import { regionGrantKey } from "../lib/messages/utils.js"

/**
 * CP-ctx-056 R-1 at the REAL STAGING boundary (§6 item 1, partial).
 *
 * WHAT THIS ESTABLISHES, and it is not covered anywhere else. CP-056 §4.1 decided the
 * unrecordable-identity floor sits at BIND rather than at staging, on the reasoning that healthy
 * overflow binds and installs synchronously without passing the pre-save gate. That decision has
 * a testable consequence: a region operation whose source Task carries an EMPTY call id must be
 * ADMITTED and STAGED by a real body tool, and refused only later. The R-1 unit cases drive
 * `bindCommitCandidate` directly, so they assume that consequence rather than test it - if
 * staging had refused instead, they would still pass and the floor would be in the wrong place.
 *
 * WHAT THIS DOES NOT ESTABLISH, stated plainly rather than implied by the file's existence: the
 * refusal is NOT driven here through either real caller. The full matrix §6 item 1 asks for -
 * explicit `execute-management` and the overflow auto-apply caller, both identifier states, a
 * multi-target queue with the bad target second, and the withholding fallback - is not present.
 * It is blocked on accounting-currency preconditions that sit IN FRONT of R-1 on both real paths
 * and that the direct-bind cases never encounter:
 *
 *   - explicit: `execute.ts:87` `hasKnownOwningRequestMismatch` refuses with "Current request and
 *     accepted ordinary reading use different model identities" before bind is reached.
 *     `observeTestReadingRequest(state, messageId, TEST_ORDINARY_READING)` alone did not satisfy
 *     it, so at least one further binding between the invoking request and the accepted reading
 *     remains to be identified.
 *   - overflow: `applyQueueOnOverflowPreflight` returns a result with `opCount: 0` rather than
 *     reaching bind, so the staged region operation is compiling to nothing under this fixture.
 *
 * Both are fixture problems rather than product defects on current evidence, but neither was
 * resolved, so no claim is made about the overflow transport floor here.
 */

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const CHILD: string = FIXTURE.childSessionId
const PARENT = "ses_parent00000000000000000000000000"

const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing - regenerate the capture`)
    return found.text
}

let seq = 0
const nextPartId = () => `prt_r1real${String(++seq).padStart(20, "0")}`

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
        manageNotification: "none",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
        contextAwareness: {
            enabled: true,
            hardFloor: { enabled: false, retentionPct: 0.5 },
            stepProtection: 0,
            promotion: { enabled: true },
            overflowProtection: { enabled: true },
        },
        tools: {
            settings: { protectedTools: [] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: [] },
            prune: { permission: "allow" },
        },
    }
}

/** instruction -> task start -> callback, with the task start's callID under the caller's control. */
function scenario(startCallId: string) {
    const human = {
        info: { id: `msg_human${String(++seq).padStart(21, "0")}`, role: "user", sessionID: PARENT, time: { created: 1 } },
        parts: [{ id: nextPartId(), type: "text", text: "THE ACTUAL INSTRUCTION" }],
    }
    const start = {
        info: {
            id: `msg_assistant${String(++seq).padStart(17, "0")}`,
            role: "assistant",
            sessionID: PARENT,
            time: { created: 1_756_000_050_000 },
        },
        parts: [
            { id: nextPartId(), type: "step-start" },
            {
                id: nextPartId(),
                type: "tool",
                tool: "task",
                callID: startCallId,
                state: {
                    status: "completed",
                    input: { description: "run the analysis" },
                    metadata: { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: PARENT },
                    output: bytes("running.started"),
                },
            },
        ],
    }
    const callback = {
        info: { id: `msg_callback${String(++seq).padStart(18, "0")}`, role: "user", sessionID: PARENT, time: { created: 1_756_000_100_000 } },
        parts: [{ id: nextPartId(), type: "text", synthetic: true, text: bytes("completed.evidence_line") }],
    }
    const messages: any[] = [human, start, callback]

    const state: any = createSessionState()
    // NOT `state.sessionId`. Setting it to anything other than the messages' own `sessionID`
    // makes every region ref resolve `missing-target` ("no message with that ref"), which is a
    // silent fixture failure that looks exactly like a product defect.
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 800
    state.contextAwareness.usableCapacity = 1_000
    state.modelContextLimit = 1_000
    state.modelInputLimit = 1_000
    state.managementEntryTokenCount = 800
    state.messageRefs.byRef.set("msg0002", callback.info.id)
    state.manageableIdMapFrozen = true
    state.promotedCallIds.add(regionGrantKey(callback.info.id, callback.parts[0].id, "task_result"))

    return { messages, state, callbackId: callback.info.id }
}

const REGION_REF = "msg0002-task_result"

function toolCtx(state: any, messages: any[]): any {
    const client: any = {
        session: { messages: async () => ({ data: messages }), prompt: async () => {} },
        tui: { showToast: async () => {} },
    }
    return { client, config: makeConfig(), workingDirectory: "", logger: noopLogger, getState: () => state }
}

const regionOpsOf = (state: any) =>
    state.stagedOps.filter((op: any) => "regions" in op || "region" in op)

async function stagePrune(s: any) {
    return await executePruneOperation(
        toolCtx(s.state, s.messages),
        { sessionID: null as any, messageID: "" },
        [REGION_REF],
        "noise",
        "Prune",
    )
}

async function stageDistill(s: any) {
    const tool = createDistillTool(toolCtx(s.state, s.messages)) as any
    return (await tool.execute(
        { targets: [{ id: REGION_REF, distillation: "short core" }] },
        { sessionID: null as any, messageID: "" },
    )) as string
}

describe("CP-ctx-056 R-1 - the floor is at bind, so real staging admits an unrecordable identity", () => {
    for (const [label, stage] of [
        ["prune", stagePrune],
        ["extract-distill", stageDistill],
    ] as const) {
        it(`${label}: a real body tool STAGES a region whose source call id is empty`, async () => {
            const s = scenario("")
            const message = await stage(s)
            assert.equal(
                regionOpsOf(s.state).length,
                1,
                `staging must admit it - the refusal belongs at bind (CP-056 §4.1): ${message}`,
            )
        })

        it(`${label}: CONTROL - a normal nonempty source call id also stages`, async () => {
            // Without this the case above could pass because staging admits everything for some
            // unrelated reason, rather than because the empty identity is deliberately deferred.
            const s = scenario("toolu_realpath_normal01")
            const message = await stage(s)
            assert.equal(regionOpsOf(s.state).length, 1, `a recordable identity stages: ${message}`)
        })
    }
})
