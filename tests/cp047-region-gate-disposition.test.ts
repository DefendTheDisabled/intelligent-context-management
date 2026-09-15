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
 * consumer. For a selected, current compound target, compress first resolves the fragment against
 * synchronous CallIDs in its parent. A concrete match wins even when grammar classifies that
 * spelling as region-shaped; only a zero-match region-shaped fragment is refused at compress's
 * message-selection scale. Neither path consults the region list. Building one for a compress-only
 * session would therefore be work with no consumer — the opposite error from step 1's, where a
 * real consumer had no producer.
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

import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import { __setPhysicalWriteForTests } from "../lib/state/persistence.js"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { buildAsyncRegionContext } from "../lib/messages/target-classification.js"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import { stepChronology } from "../lib/state/utils.js"
import { compoundRefFragmentKind } from "../lib/messages/utils.js"
import { mintCallIdFragment } from "../lib/ref-grammar.js"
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

// The lookup-before-kind positive below drives a SUCCESSFUL compress, which persists; the
// physical writer is stubbed so it never touches disk.
before(() => __setPhysicalWriteForTests(async () => {}))
after(() => __setPhysicalWriteForTests(null))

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

/**
 * CP-ctx-061 061-B1 — a message whose SYNCHRONOUS CallIDs are spelled like exposed region tags.
 *
 * `toolu_task_result` beside `toolu_task_resultX` forces the shorter to mint as its whole stripped
 * form, which IS `task_result` (`tests/compound-refs.test.ts:373-392`). The grammar classifies that
 * fragment `"region"`, so it is the exact input on which kind-first dispatch and lookup-first
 * resolution disagree.
 */
const syncOutputsMessage = (callIDs: string[]): any => ({
    info: {
        id: `msg_sync${String(++seq).padStart(21, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_050_000 },
    },
    parts: [
        { id: partId(), type: "step-start" },
        ...callIDs.map((callID) => ({
            id: partId(),
            type: "tool",
            tool: "read",
            callID,
            state: {
                status: "completed",
                input: { filePath: `${callID}.txt` },
                output: "SYNC OUTPUT ".repeat(40),
            },
        })),
        { id: partId(), type: "step-finish" },
    ],
})

/** msg0001 holds the collision pair; msg0002 supplies ordinary removable content. */
function syncCollisionScene(
    parentCallIDs: string[] = ["toolu_task_result", "toolu_task_resultX"],
) {
    const messages = [
        humanMessage("THE ACTUAL INSTRUCTION"),
        syncOutputsMessage(parentCallIDs),
        syncOutputsMessage(["toolu_removable01"]),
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
    for (const callID of [...parentCallIDs, "toolu_removable01"]) {
        state.toolParameters.set(callID, {
            tool: "read",
            parameters: { filePath: `${callID}.txt` },
            step: 0,
            tokenCount: 500,
        })
        state.toolIdList.push(callID)
    }
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    state.currentStep = stepChronology(state, messages, new Set<string>()).total
    // DERIVED from the real mint, not hardcoded: the ref an agent would actually be shown for
    // this parent's population. With the collision pair that is `task_result`; with the solo
    // long CallID it is `task_r` — the CP's second canonical witness.
    return {
        messages,
        state,
        preserveRef: `msg0001-${mintCallIdFragment(parentCallIDs[0], parentCallIDs)}`,
    }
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

        assert.ok(err, "a selected/current callback ref with no synchronous match must be rejected")
        // The fixture proves the parent gates and zero-synchronous-match premise before testing scale.
        assert.equal(
            err!.message,
            `preserve ref ${s.regionRef}: region refs not accepted`,
            "the rejection must report only the unprompted region-ref fact",
        )
    })

    /**
     * BOTH canonical region-shaped witnesses, through the REAL compress consumer.
     *
     * §12.2 item 3 names two: `toolu_task_result` beside `toolu_task_resultX` mints the exact
     * fragment `task_result`, and `toolu_task_resultXXXX` alone mints `task_r`. Pass 2 drove only
     * the first through a real consumer and left `task_r` at the helper — the audit's MUST FIX 3.
     * Each parent's ref is DERIVED from the real mint for that parent's own population, so the
     * fixture cannot assert a spelling the producer would not issue.
     */
    const REGION_SHAPED_WITNESSES = [
        {
            label: "task_result (collision pair)",
            fragment: "task_result",
            parent: ["toolu_task_result", "toolu_task_resultX"],
            resolves: "toolu_task_result",
        },
        {
            label: "task_r (solo long CallID)",
            fragment: "task_r",
            parent: ["toolu_task_resultXXXX"],
            resolves: "toolu_task_resultXXXX",
        },
    ] as const

    for (const witness of REGION_SHAPED_WITNESSES) {
        it(`DISCRIMINATING POSITIVE - ${witness.label} resolves through real compress`, async () => {
            const s = syncCollisionScene([...witness.parent])

            // FIXTURE GUARDS. (1) the mint really did issue this spelling for this parent;
            // (2) grammar really does read it as a region tag. If either stopped holding the
            // test would pass for the wrong reason - it would no longer cross the kind boundary
            // at all, and would discriminate nothing.
            assert.equal(
                s.preserveRef,
                `msg0001-${witness.fragment}`,
                "the mint must issue this witness's fragment for this parent's own population",
            )
            assert.equal(
                compoundRefFragmentKind(s.preserveRef),
                "region",
                "the fixture must cross the grammar-kind boundary, or it tests nothing",
            )

            const tool = createCompressTool({
                client: {
                    session: {
                        messages: async () => ({ data: s.messages }),
                        prompt: async () => {},
                    },
                    tui: { showToast: async () => {} },
                },
                config: compressOnlyConfig(),
                workingDirectory: "",
                logger: noopLogger,
                getState: () => s.state,
            } as any) as any

            const err = await tool
                .execute(
                    {
                        topic: "Range Summary",
                        content: {
                            startId: "msg0000",
                            endId: "msg0002",
                            summary: "a short consolidated summary of the range",
                        },
                        preserve: [s.preserveRef],
                    },
                    {
                        sessionID: PARENT as any,
                        messageID: s.messages[3].info.id,
                        ask: async () => {},
                    },
                )
                .then(
                    () => null,
                    (e: Error) => e,
                )

            assert.equal(
                err,
                null,
                `a synchronous CallID must win over its region SPELLING, but compress threw: ${err?.message}`,
            )
            const staged: any = s.state.stagedOps[0]
            assert.equal(staged?.tool, "compress", "the operation must have staged")
            assert.deepEqual(
                staged.preserveCallIds,
                [witness.resolves],
                "the fragment must resolve to the output that minted it",
            )
            // MUTATION SENSITIVITY: dispatching on `classifyCompoundRefFragment` before the
            // concrete lookup turns this exact case back into `region refs not accepted`.
            assert.deepEqual(
                staged.preserveRefLabels,
                [{ ref: s.preserveRef, callID: witness.resolves }],
                "the submitted ref is carried as a diagnostic label",
            )
        })
    }
})
