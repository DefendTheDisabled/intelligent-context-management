/**
 * CP-ctx-047 7 item 10 - the region-list gate was deliberately NOT widened, and this file is why
 * that is a decision rather than an omission.
 *
 * WHAT HAPPENED. Step 2 widened the manageable-map growth gate from capacity-scoped to every
 * management phase, and widened its capability conjunct to `anyToolEnabled` so a compress-only
 * session gets an address map. The PARALLEL gate on `deriveAsyncRegionListEntries`
 * (`inject.ts:1299-1303`) was left at `(pruneEnabled || distillEnabled)`. The CP told me not to
 * assume changing map construction changes either growth gate, so the two were decided separately.
 *
 * THE REASON, which is the thing actually worth pinning: `asyncRegionListMap` has no compress
 * consumer. Compress resolves region authority through the GRANT store (`promotedCallIds` via
 * `regionGrantKey`), and it rejects a region-form `preserve` outright on GRAMMAR, at
 * `compress.ts:239-245`, BEFORE it ever reaches the `manageableIdMap` lookup at `:247`. So a
 * compress-only session has nothing to do with the region list, and building one for it would be
 * work with no consumer - the opposite error from step 1's, where a real consumer had no producer.
 *
 * WHY A COMMENT WAS NOT ENOUGH. A mutation widening that gate to `anyToolEnabled` killed NOTHING
 * across 3,502 tests. An argued disposition that no test observes is indistinguishable from an
 * oversight the moment its author is gone, and this project has hit the "comment asserts a reason
 * the code does not test" family repeatedly. These tests make the narrow gate observable and pin
 * the reason it is right.
 *
 * THE POSITIVE CONTROL IS LOAD-BEARING, not decoration. "The region list is empty in a
 * compress-only session" is satisfied just as well by a fixture that classifies no callback at
 * all. Test 1 therefore proves the SAME messages DO populate the list when prune/distill are
 * enabled. Without it, tests 2 and 3 pass vacuously against a broken fixture.
 *
 * NOT DUPLICATED HERE: that a compound-ref `preserve` resolves in a compress-only configuration is
 * step 1's claim and lives in `cp047-compress-only-preserve.test.ts`.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { buildAsyncRegionContext } from "../lib/messages/target-classification.js"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import { stepChronology } from "../lib/state/utils.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"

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

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

let seq = 0
const partId = () => `prt_regiongate${String(++seq).padStart(17, "0")}`

/** All three tools enabled. */
function allToolsConfig(): any {
    const config: any = deepCloneConfig(defaultConfig)
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.stepProtection = 0
    config.compactionAuto = false
    // `regionListEligible` admits a RAW region only when its tool is not body-protected or a grant
    // exists (`inject.ts:503`). Dropping `task` from body protection exercises 4.2's documented
    // path - "an unpromoted raw region is not automatically unavailable" - and keeps this fixture
    // free of a promotion step that is irrelevant to the gate under test. It is set on the SHARED
    // base deliberately: both configurations inherit it, so the only difference between the two
    // scenes below remains the capability conjunct.
    config.tools.settings.protectedTools = []
    return config
}

/** Compress-only: the two body tools denied, exactly as `resolveManagementCapabilities` reads it. */
function compressOnlyConfig(): any {
    const config = allToolsConfig()
    config.tools.prune.permission = "deny"
    config.tools.distill.permission = "deny"
    return config
}

const humanMessage = (text: string): any => ({
    info: {
        id: `msg_user${String(++seq).padStart(21, "0")}`,
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_000_000 },
    },
    parts: [{ id: partId(), type: "text", text }],
})

const taskStartMessage = (): any => ({
    info: {
        id: `msg_assistant${String(++seq).padStart(17, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_050_000 },
    },
    parts: [
        { id: partId(), type: "step-start" },
        {
            id: partId(),
            type: "tool",
            tool: "task",
            callID: `toolu_start${++seq}`,
            state: {
                status: "completed",
                input: { description: "run the analysis" },
                metadata: {
                    background: true,
                    sessionId: CHILD,
                    jobId: CHILD,
                    parentSessionId: PARENT,
                },
                output: bytes("running.started"),
            },
        },
    ],
})

const callbackMessage = (text: string): any => ({
    info: {
        id: `msg_callback${String(++seq).padStart(18, "0")}`,
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_100_000 },
    },
    parts: [{ id: partId(), type: "text", synthetic: true, text }],
})

const trailingAssistant = (): any => ({
    info: {
        id: `msg_tail${String(++seq).padStart(21, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_150_000 },
    },
    parts: [
        { id: partId(), type: "step-start" },
        { id: partId(), type: "text", text: "TAIL REPLY" },
    ],
})

/**
 * One classified async callback in a live management phase. `state.sessionId` MUST equal the
 * messages' `sessionID`: mismatch makes every region ref resolve `missing-target` and reads
 * exactly like a product defect.
 */
function scene() {
    const messages = [
        humanMessage("THE ACTUAL INSTRUCTION"),
        taskStartMessage(),
        callbackMessage(bytes("completed.evidence_line")),
        trailingAssistant(),
    ]
    const state: any = createRawSessionState()
    state.sessionId = PARENT
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.phaseReason = "assessment"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = 950_000
    state.contextAwareness.lastUsagePct = 95
    state.managementEntryTokenCount = 950_000
    state.resolvedMode = "optimize"
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    state.currentStep = stepChronology(state, messages, new Set<string>()).total
    return { messages, state, regionRef: "msg0002-task_result", callbackRef: "msg0002" }
}

function regionInput(state: any, messages: any[]): any {
    return {
        context: buildAsyncRegionContext(state, messages, classifyAsyncCallbacks(messages)),
        deliverySteps: stepChronology(state, messages, new Set<string>()).stepAtMessage,
    }
}

/** Drive the real injection path, which is what actually decides whether the list is built. */
function inject(state: any, config: any, messages: any[]): void {
    insertManagementContext(state, config, noopLogger, [...messages], regionInput(state, messages))
}

describe("CP-ctx-047: the region-list gate is narrow BY DECISION, and compress does not need it", () => {
    it("POSITIVE CONTROL - with prune/distill enabled these messages DO populate the region list", () => {
        const s = scene()
        inject(s.state, allToolsConfig(), s.messages)
        assert.ok(
            s.state.asyncRegionListMap.size > 0,
            "fixture premise failed: this callback must classify and become a region entry, or " +
                "the compress-only assertions below prove nothing about the GATE",
        )
        assert.ok(
            s.state.asyncRegionListMap.has(s.regionRef),
            `expected ${s.regionRef} in the region list, got [${[...s.state.asyncRegionListMap.keys()].join(", ")}]`,
        )
    })

    it("compress-only leaves the region list unbuilt - the gate did not widen with the map", () => {
        const s = scene()
        inject(s.state, compressOnlyConfig(), s.messages)
        assert.equal(
            s.state.asyncRegionListMap.size,
            0,
            "a compress-only session has no consumer for the region list; building one would be " +
                "work with no consumer. Widening this gate to `anyToolEnabled` kills this test.",
        )
    })

    it("REASON - compress rejects a region-form preserve on grammar, before any map lookup", async () => {
        const s = scene()
        const config = compressOnlyConfig()
        // Deliberately NOT injected: the point is that this path never consults a region list, so
        // it must behave identically whether or not one was ever built.
        const tool = createCompressTool({
            client: {
                session: {
                    messages: async () => ({ data: s.messages }),
                    prompt: async () => {},
                },
                tui: { showToast: async () => {} },
            },
            config,
            workingDirectory: "",
            logger: noopLogger,
            getState: () => s.state,
        } as any) as any

        const err = await tool
            .execute(
                {
                    topic: "Range Summary",
                    content: {
                        startId: "msg0001",
                        endId: "msg0003",
                        summary: "a short consolidated summary of the range",
                    },
                    preserve: [s.regionRef],
                },
                { sessionID: PARENT as any, messageID: s.messages[3].info.id, ask: async () => {} },
            )
            .then(
                () => null,
                (e: Error) => e,
            )

        assert.ok(err, "a region-form preserve must be rejected, not accepted")
        // The grammar rejection at `compress.ts:239-245`, NOT the `manageableIdMap` miss at `:247`.
        // If compress ever started resolving regions through a list, this message would change.
        assert.match(
            err!.message,
            /async-callback-region form/,
            `expected the region-form rejection, got: ${err!.message}`,
        )
        assert.ok(
            !/not found in range/.test(err!.message),
            "a 'not found in range' message would mean compress fell through to a MAP lookup - " +
                "which is exactly the coupling this disposition denies",
        )
        assert.match(
            err!.message,
            new RegExp(`Use ${s.callbackRef} to keep the containing message`),
            "the rejection must name the message ref, the affordance CP-054 DD-U1 actually provides",
        )
    })
})
