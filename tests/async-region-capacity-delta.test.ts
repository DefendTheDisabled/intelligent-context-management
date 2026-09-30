/**
 * CP-040 §4.2 — a promoted async region reaches the manageable-outputs list on the ONE surface a
 * promoted callID reaches it: the capacity delta.
 *
 * WHAT THIS IS NOT, stated first because the sub-lane's whole risk was building the wrong thing.
 * There is no promotion-triggered rebuild of the entry-frozen list base, for EITHER class:
 * `buildManageableItemsList` renders `entryListLines`, snapshotted once when
 * `managementListInitialized` flips, and promotion does not reset it. So a promoted protected TOOL
 * OUTPUT is not listed either. Regions are given parity with that behaviour and nothing more —
 * giving them a better discovery surface than promoted tool outputs would invert the parity thesis
 * this CP exists to serve.
 *
 * THE PREMISE THE LANE RESTS ON IS VERIFIED HERE, NOT ASSUMED (§1 below). "A promoted callID
 * surfaces in the capacity delta" is the asymmetry's other half; if it were false there would be
 * no asymmetry to close and this lane would be building a new affordance rather than parity. It is
 * proved with the same instrument, in the same phase, in the same test as the region claim.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { handlePromote } from "../lib/commands/promote.js"
import {
    deriveAsyncRegionListEntries,
    insertManagementContext,
    type AsyncRegionListInput,
} from "../lib/messages/inject.js"
import { buildAsyncRegionContext } from "../lib/messages/target-classification.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"
import { stepChronology } from "../lib/state/utils.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { regionGrantKey } from "../lib/messages/utils.js"
import { createChatMessageTransformHandler } from "../lib/hooks.js"
import {
    asyncRegionKey,
    asyncRegionTargetFor,
    classifyAsyncCallbacks,
} from "../lib/messages/async-task-return.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const CHILD: string = FIXTURE.childSessionId
const PARENT = "ses_parent00000000000000000000000000"

const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing — regenerate the capture`)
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
const partId = () => `prt_capdelta${String(++seq).padStart(19, "0")}`

const TASK_DESCRIPTION = "run the analysis"
const READ_CALL = "toolu_readaaaaaa"
const READ_REF = "msg0003-readaa"

const humanMessage = (text: string): any => ({
    info: {
        id: `msg_human${String(++seq).padStart(21, "0")}`,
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
                input: { description: TASK_DESCRIPTION },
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

/** A PROTECTED tool output, so the callID half of the parity claim has a real subject. */
const protectedToolMessage = (): any => ({
    info: {
        id: `msg_asstx${String(++seq).padStart(19, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_110_000 },
    },
    parts: [
        { id: partId(), type: "step-start" },
        {
            id: partId(),
            type: "tool",
            callID: READ_CALL,
            tool: "write",
            state: {
                status: "completed",
                input: { filePath: "/w/out.txt" },
                output: "W".repeat(400),
            },
        },
    ],
})

const asstText = (text: string): any => ({
    info: {
        id: `msg_asst${String(++seq).padStart(20, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_020_000 },
    },
    parts: [
        { id: partId(), type: "step-start" },
        { id: partId(), type: "text", text },
    ],
})

/** Comfortably past the default stepProtection (4) — promotion grants over protection, not recency. */
const agingSteps = (n = 5): any[] =>
    Array.from({ length: n }, (_, i) => asstText(`AGING STEP ${i}`))

const makeConfig = (over: (c: any) => void = () => {}): any => {
    const config = withLegacyProtection(deepCloneConfig(defaultConfig))
    // Isolate the capacity surface: positions off keeps line assertions exact, and a shown
    // management-phase notice keeps the threshold branch from firing.
    config.contextAwareness.positionHints = false
    // CP-ctx-047 step 6 (E-48): `capacityListRefresh` and `manageableListCap` are retired with the
    // surface they configured - the capacity delta and its display cap. Nothing replaces them:
    // `icm-cmd enumerate` is agent-invoked and paginates by explicit `--limit`/byte bound rather
    // than by a configured cap, so there is no successor key to set here.
    over(config)
    return config
}

/**
 * instruction → task start → callback → protected write → aging steps.
 * Message refs are seeded for every message, exactly as production's `assignMessageRefs` does.
 */
function conversation() {
    const messages = [
        humanMessage("THE ACTUAL INSTRUCTION"),
        taskStartMessage(),
        callbackMessage(bytes("completed.evidence_line")),
        protectedToolMessage(),
        ...agingSteps(),
    ]
    const state: any = createRawSessionState()
    state.sessionId = PARENT
    state.agentName = "test-agent"
    // `promote` refuses outside a management phase, and every scenario here promotes.
    state.contextAwareness.managementPhaseActive = true
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    state.currentStep = stepChronology(state, messages, new Set<string>()).total
    return { messages, state, callbackRef: "msg0002", regionRef: "msg0002-task_result" }
}

/**
 * Put the session in a live capacity-threshold phase whose entry list has already been captured —
 * the only regime in which the delta path runs at all (`inject.ts` `capacityActive`).
 */
function enterCapacityPhase(state: any): void {
    state.contextAwareness.activated = true
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = 950_000
    state.contextAwareness.lastUsagePct = 95
    state.resolvedMode = "cyclic"
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.phaseReason = "capacity-threshold"
    state.managementListInitialized = true
    state.manageableIdMapFrozen = true
    state.managementEntryTokenCount = 950_000
}

function injectedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

function regionInput(
    state: any,
    transformMessages: any[],
    persistedMessages = transformMessages,
): AsyncRegionListInput {
    return {
        context: buildAsyncRegionContext(
            state,
            persistedMessages,
            classifyAsyncCallbacks(transformMessages),
        ),
        deliverySteps: stepChronology(state, transformMessages, new Set<string>()).stepAtMessage,
    }
}

function injectWithRegionEvidence(
    state: any,
    config: any,
    view: any[],
    persistedMessages: any[],
): void {
    insertManagementContext(
        state,
        config,
        noopLogger,
        view,
        regionInput(state, view, persistedMessages),
    )
}

const DELTA = /become manageable since this phase began/

// ===========================================================================
// 1. The instrument, and the premise the lane rests on
// ===========================================================================

// ===========================================================================
// CP-ctx-047 step 6 - RETIRED: "the capacity delta IS the discovery channel for promoted content".
//
// The delta was the channel; step 6 removes it. Promotion's own DISCLOSURE survives and is
// guarded where it lives - `manage-reject-templates.test.ts` pins promote's exact success and
// reject lines, including the relation-local authority sentence for all four S/C cells, and
// `cp047-one-coordinate.test.ts` pins the position hint on that line. Region discovery is now
// carried by `icm-cmd enumerate`, whose rows are guarded in `cp047-enumerate-rows.test.ts`.
// ===========================================================================

// ===========================================================================
// 2. Promotion appends the region enumeration
// ===========================================================================

describe("CP-040 §4.2 — `promote msgNNNN` records the region for the list", () => {
    it("appends one entry, keyed by the compound ref, valued by the durable region key", async () => {
        const { messages, state, callbackRef, regionRef } = conversation()
        const callback = messages[2]

        assert.equal(state.asyncRegionListMap.size, 0, "precondition: empty")
        const result = await handlePromote({
            client: {},
            state,
            config: makeConfig(),
            logger: noopLogger,
            sessionId: PARENT,
            messages,
            args: [callbackRef],
        } as any)
        assert.equal(result.success, true, result.message)

        assert.equal(state.asyncRegionListMap.size, 1)
        const entry = state.asyncRegionListMap.get(regionRef)
        assert.ok(entry, `no entry under ${regionRef}`)

        const target = asyncRegionTargetFor({
            parentMessageId: callback.info.id,
            partId: callback.parts[0].id,
            region: "task_result",
        })
        assert.ok(target)
        assert.equal(entry.regionKey, asyncRegionKey(target!))
        assert.equal(entry.messageRef, callbackRef)
        assert.ok(entry.tokens > 0, "the region's own token count")

        // The grant and the enumeration are written together — neither alone is the promoted state.
        assert.equal(
            state.promotedCallIds.has(
                regionGrantKey(callback.info.id, callback.parts[0].id, "task_result"),
            ),
            true,
        )
    })

    it("the description is the SOURCE TASK's, so the line reads like a synchronous task output", async () => {
        const { messages, state, callbackRef, regionRef } = conversation()
        const taskPart = messages[1].parts[1]
        // The source Task must be in the tool cache for its description to be reachable — this
        // is what `syncToolCache` would have done on an earlier step.
        state.toolParameters.set(taskPart.callID, {
            tool: "task",
            parameters: { description: TASK_DESCRIPTION },
            step: 0,
            tokenCount: undefined,
        })

        await handlePromote({
            client: {},
            state,
            config: makeConfig(),
            logger: noopLogger,
            sessionId: PARENT,
            messages,
            args: [callbackRef],
        } as any)
        assert.equal(state.asyncRegionListMap.get(regionRef).description, TASK_DESCRIPTION)
    })

    it("a source Task aged out of the tool cache degrades to the bare tool name, not a throw", async () => {
        const { messages, state, callbackRef, regionRef } = conversation()
        // No `toolParameters` entry for the source Task — the ordinary long-session case.
        await handlePromote({
            client: {},
            state,
            config: makeConfig(),
            logger: noopLogger,
            sessionId: PARENT,
            messages,
            args: [callbackRef],
        } as any)
        assert.equal(state.asyncRegionListMap.get(regionRef).description, "")
    })

    it("the enumeration rests with the grant at phase exit", async () => {
        const { messages, state, callbackRef } = conversation()
        await handlePromote({
            client: {},
            state,
            config: makeConfig(),
            logger: noopLogger,
            sessionId: PARENT,
            messages,
            args: [callbackRef],
        } as any)
        assert.equal(state.asyncRegionListMap.size, 1)
        exitManagementPhase(state)
        assert.equal(state.asyncRegionListMap.size, 0, "cleared with promotedCallIds")
        assert.equal(state.promotedCallIds.size, 0)
    })
})

describe("CP-ctx-054 L3 — storage evidence and mint-once region candidates", () => {
    it("admits a host-recorded callback but rejects the request-only lookalike", () => {
        const { messages, state, regionRef } = conversation()
        const config = makeConfig()
        config.tools.settings.protectedTools = []
        config.tools.compress.protectedTools = []

        const withoutStoredCallback = messages.filter((_: any, i: number) => i !== 2)
        deriveAsyncRegionListEntries(
            state,
            config,
            regionInput(state, messages, withoutStoredCallback),
        )
        assert.equal(state.asyncRegionListMap.has(regionRef), false)

        deriveAsyncRegionListEntries(state, config, regionInput(state, messages, messages))
        assert.equal(state.asyncRegionListMap.has(regionRef), true)
    })

    it("mints and tokenizes once across repeated entry/delta/revalidation passes", () => {
        const { messages, state, regionRef } = conversation()
        const config = makeConfig()
        config.tools.settings.protectedTools = []
        config.tools.compress.protectedTools = []
        const input = regionInput(state, messages, messages)
        let calls = 0
        const estimate = (body: string): number => {
            calls++
            return body.length
        }

        deriveAsyncRegionListEntries(state, config, input, estimate)
        const first = state.asyncRegionListMap.get(regionRef)
        deriveAsyncRegionListEntries(state, config, input, estimate)

        assert.equal(calls, 1)
        assert.equal(state.asyncRegionListMap.get(regionRef), first, "the minted entry is reused")
    })

    it("rebuilds lazily on the next injection after reset clears the derived cache", () => {
        const { messages, state, regionRef } = conversation()
        const config = makeConfig()
        config.tools.settings.protectedTools = ["task"]
        config.tools.compress.protectedTools = ["task"]
        state.allPromoted = true
        state.resetActive = true
        state.asyncRegionListMap.clear()
        state.managementListInitialized = false
        state.manageableIdMapFrozen = false
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "in-session-reset"

        assert.equal(state.asyncRegionListMap.size, 0, "reset itself does not rebuild eagerly")
        const view = [...messages]
        injectWithRegionEvidence(state, config, view, messages)
        assert.equal(state.asyncRegionListMap.has(regionRef), true)
    })

    // CP-ctx-047 step 6 - RETIRED: "keeps a region line through frozen-base revalidation by ref
    // class". Wholly about the entry freeze: it re-injected twice and asserted the region LINE
    // survived revalidation. Step 6 deletes the freeze, so there is no second render to compare.
    // Mint-once/tokenize-once across repeated passes is the durable property underneath it and is
    // retained above.

    // CP-ctx-047 step 6 - RETIRED: "surfaces an unprotected S=0 region that arrives after capacity
    // entry". Its subject was the capacity delta's growth ANNOUNCEMENT ("has become manageable
    // since this phase began"), which exists only to refresh a frozen list. The durable half - that
    // a region arriving mid-phase is admitted to the address map and so remains addressable - is
    // retained above by "rebuilds lazily on the next injection after reset clears the derived
    // cache", which asserts `asyncRegionListMap.has(regionRef)` after injection.

    // CP-ctx-047 step 6 - RETIRED: "delists a withheld sync output and restores its frozen ref
    // when withholding clears". Both halves observed a rendered list line, and the "frozen ref" it
    // restored was the entry freeze, which step 6 deletes as unsound (see the drift item on
    // request-only tail cache). The WITHHELD meaning it carried is guarded twice over: its
    // map-level twin "never admits an already-withheld sync output during entry-map construction"
    // is retained directly below, and the row-level form is ported to
    // `cp047-enumerate-rows.test.ts` "a WITHHELD occurrence reports `withheld` in place of a size".

    it("never admits an already-withheld sync output during entry-map construction", () => {
        const { messages, state } = conversation()
        const config = makeConfig()
        state.contextAwareness.activated = true
        state.phaseReason = "optimization-checkpoint"
        state.managementListInitialized = false
        state.manageableIdMapFrozen = false
        state.toolParameters.set(READ_CALL, {
            tool: "write",
            parameters: { filePath: "/w/out.txt" },
            step: 0,
            tokenCount: 100,
        })
        state.toolIdList.push(READ_CALL)
        state.promotedCallIds.add(READ_CALL)
        state.overflowWithheldCallIds.add(READ_CALL)

        const view = [...messages]
        insertManagementContext(state, config, noopLogger, view)
        assert.equal(
            [...state.manageableIdMap.values()].includes(READ_CALL),
            false,
            "isManageableEligible rejects before a ref can be minted",
        )
    })
})

// ===========================================================================
// 3. The region reaches the delta — and only there
// ===========================================================================

// ===========================================================================
// CP-ctx-047 step 6 - RETIRED: "a promoted region renders in the capacity delta".
//
// This describe is 10.3 control 3, and the CP is explicit that what ports is THE MEANINGS, not
// the display exclusion. All eight tests observed a RENDERED delta line, and each failed its own
// positive control once the surface went ("control: it renders without the condition") - which is
// the honest signal that the subject is gone, not merely relocated.
//
// THE THREE MEANINGS, and where each is guarded now:
//   - STAGED != UNUSABLE (a staged row stays diagnostic and retargetable, rather than vanishing):
//     `cp047-enumerate-rows.test.ts` "`queued:` names the staged operation" - the row RENDERS and
//     names its staged operation, which is the stronger form of the same claim.
//   - WITHHELD is a notice with no body: ported by step 6 to
//     `cp047-enumerate-rows.test.ts` "a WITHHELD occurrence reports `withheld` in place of a size".
//     Its map-level twin - "never admits an already-withheld sync output during entry-map
//     construction" - is retained above and still passes.
//   - PARENT-GONE is scope restart / absence: ALREADY guarded, so nothing was ported for it -
//     `cp047-enumerate-rows.test.ts` "THE DIVERGENCE: the two render differently from the SAME
//     missing-name observable" asserts the evicted row reads `no ref (address evicted)` and
//     claims no protection, contrasted against a step-held row built from the same observable.
//
// Region DISCOVERY and ADMISSION are untouched: `deriveAsyncRegionListEntries` survives, and
// "`promote msgNNNN` records the region for the list" above still drives it end to end.
// ===========================================================================

// ===========================================================================
// CP-ctx-047 step 6 - RETIRED: "post-audit region evidence supply".
//
// Every test here supplied or invalidated evidence for the capacity delta's FROZEN BASE and
// read the result back off the rendered delta (`entryListLines`). Step 6 deletes the entry
// freeze, `entryListLines` and the delta, so these read an undefined container - they cannot be
// re-pointed, because the artefact they inspect no longer has a producer.
//
// The freeze is not merely removed, it is removed as UNSOUND: the drift item "Byte-stability does
// not protect cache in the request-only tail - position does" records `inject.ts:911`'s
// "byte-identical to entry -> cache-safe" as resting on a false premise. Re-homing a
// frozen-line-survival assertion would have preserved that premise.
//
// WHAT SURVIVES, and where it is guarded:
//   - region evidence ADMISSION (host-recorded callback admitted, request-only lookalike
//     rejected) - "admits a host-recorded callback but rejects the request-only lookalike",
//     retained above.
//   - MINT-ONCE / tokenize-once across repeated passes, and lazy rebuild after reset clears the
//     derived cache - both retained above; they are the durable half of this file.
//   - the evidence STORE itself is persisted and unchanged by step 6.
// ===========================================================================
