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
    const config = deepCloneConfig(defaultConfig)
    // Isolate the capacity surface: positions off keeps line assertions exact, and a shown
    // management-phase notice keeps the threshold branch from firing.
    config.contextAwareness.positionHints = false
    config.contextAwareness.capacityListRefresh = true
    config.contextAwareness.manageableListCap = 40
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

describe("CP-040 §4.2 — the capacity delta IS the discovery channel for promoted content", () => {
    it("a promoted protected CALLID surfaces there — the other half of the asymmetry", async () => {
        const { messages, state } = conversation()
        enterCapacityPhase(state)

        // Cache the protected write exactly as `syncToolCache` does: cached with an UNDEFINED
        // token count, which is why the rendered line below carries no `(~N tokens)`.
        state.toolParameters.set(READ_CALL, {
            tool: "write",
            parameters: { filePath: "/w/out.txt" },
            step: 0,
            tokenCount: undefined,
        })
        state.toolIdList.push(READ_CALL)

        // NEGATIVE CONTROL FIRST: unpromoted, the callID is not in the map and does not render.
        const before = [...messages]
        insertManagementContext(state, makeConfig(), noopLogger, before)
        assert.equal(
            injectedText(before).includes(READ_REF),
            false,
            "precondition: an unpromoted protected output does not surface",
        )

        const result = await handlePromote({
            client: {},
            state,
            config: makeConfig(),
            logger: noopLogger,
            sessionId: PARENT,
            messages,
            args: [READ_REF],
        } as any)
        assert.equal(result.success, true, result.message)

        const after = [...messages]
        insertManagementContext(state, makeConfig(), noopLogger, after)
        const text = injectedText(after)
        assert.match(text, DELTA, "the delta fired")
        assert.ok(
            text.includes(`${READ_REF}: write, /w/out.txt`),
            `promoted callID line missing from:\n${text}`,
        )
    })
})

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

    it("keeps a region line through frozen-base revalidation by ref class", async () => {
        const { messages, state, regionRef } = conversation()
        const config = makeConfig()
        config.tools.settings.protectedTools = []
        config.tools.compress.protectedTools = []
        enterCapacityPhase(state)
        state.phaseReason = "optimization-checkpoint"
        state.managementListInitialized = false
        state.manageableIdMapFrozen = false

        const first = [...messages]
        injectWithRegionEvidence(state, config, first, messages)
        assert.ok(injectedText(first).includes(`${regionRef}: task`))

        const second = [...messages]
        injectWithRegionEvidence(state, config, second, messages)
        assert.ok(injectedText(second).includes(`${regionRef}: task`))
    })

    it("surfaces an unprotected S=0 region that arrives after capacity entry", () => {
        const { messages, state, regionRef } = conversation()
        const config = makeConfig()
        config.tools.settings.protectedTools = []
        config.tools.compress.protectedTools = []
        enterCapacityPhase(state)

        const view = [...messages]
        injectWithRegionEvidence(state, config, view, messages)
        const text = injectedText(view)
        assert.ok(text.includes("has become manageable since this phase began"), text)
        assert.ok(text.includes(`${regionRef}: task`), text)
    })

    it("CP-ctx-054 delists a withheld sync output and restores its frozen ref when withholding clears", () => {
        const { messages, state } = conversation()
        const config = makeConfig()
        state.contextAwareness.activated = true
        state.phaseReason = "optimization-checkpoint"
        state.managementListInitialized = false
        state.manageableIdMapFrozen = true
        state.toolParameters.set(READ_CALL, {
            tool: "write",
            parameters: { filePath: "/w/out.txt" },
            step: 0,
            tokenCount: 100,
        })
        state.toolIdList.push(READ_CALL)
        state.manageableIdMap.set(READ_REF, READ_CALL)
        state.promotedCallIds.add(READ_CALL)

        const visible = [...messages]
        insertManagementContext(state, config, noopLogger, visible)
        assert.ok(injectedText(visible).includes(`${READ_REF}: write, /w/out.txt`))

        state.overflowWithheldCallIds.add(READ_CALL)
        const withheld = [...messages]
        insertManagementContext(state, config, noopLogger, withheld)
        assert.equal(injectedText(withheld).includes(`${READ_REF}: write, /w/out.txt`), false)

        state.overflowWithheldCallIds.delete(READ_CALL)
        const restored = [...messages]
        insertManagementContext(state, config, noopLogger, restored)
        assert.ok(injectedText(restored).includes(`${READ_REF}: write, /w/out.txt`))
    })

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

describe("CP-040 §4.2 — a promoted region renders in the capacity delta", () => {
    async function promotedInCapacityPhase(configure: (c: any) => void = () => {}) {
        const ctx = conversation()
        const taskPart = ctx.messages[1].parts[1]
        ctx.state.toolParameters.set(taskPart.callID, {
            tool: "task",
            parameters: { description: TASK_DESCRIPTION },
            step: 0,
            tokenCount: undefined,
        })
        await handlePromote({
            client: {},
            state: ctx.state,
            config: makeConfig(),
            logger: noopLogger,
            sessionId: PARENT,
            messages: ctx.messages,
            args: [ctx.callbackRef],
        } as any)
        enterCapacityPhase(ctx.state)
        configure(ctx.state)
        return ctx
    }

    it("renders `msgNNNN-task_result: task, <description> (~N tokens)`", async () => {
        const { messages, state, regionRef } = await promotedInCapacityPhase()
        const entry = state.asyncRegionListMap.get(regionRef)

        const view = [...messages]
        injectWithRegionEvidence(state, makeConfig(), view, messages)
        const text = injectedText(view)

        assert.match(text, DELTA)
        assert.ok(
            text.includes(`${regionRef}: task, ${TASK_DESCRIPTION} (~${entry.tokens} tokens)`),
            `region line missing from:\n${text}`,
        )
    })

    it("surfaces once — a rendered region is recorded as surfaced, like every other ref", async () => {
        const { messages, state, regionRef } = await promotedInCapacityPhase()
        const first = [...messages]
        injectWithRegionEvidence(state, makeConfig(), first, messages)
        assert.equal(state.manageableListSurfacedRefs.has(regionRef), true)

        const second = [...messages]
        injectWithRegionEvidence(state, makeConfig(), second, messages)
        assert.equal(
            injectedText(second).includes(`${regionRef}: task,`),
            false,
            "an already-surfaced region does not re-render as new content",
        )
    })

    /**
     * EVERY ONE OF THESE IS TWO-SIDED, AND IT HAD TO BE MADE SO. As first written they asserted
     * only the absence, and a mutation that emptied the region walk entirely left all four GREEN —
     * an absence assertion cannot tell "this arm rejected it" from "no walk ran at all". Each now
     * renders the SAME scenario once without the disqualifying condition (the control) and once
     * with it, so only the arm under test can explain the difference.
     */
    async function rendersRegion(configure: (s: any, ctx: any) => any[] | void = () => {}) {
        const ctx = await promotedInCapacityPhase()
        const replaced = configure(ctx.state, ctx)
        const view = replaced ? [...replaced] : [...ctx.messages]
        injectWithRegionEvidence(ctx.state, makeConfig(), view, ctx.messages)
        return injectedText(view).includes(`${ctx.regionRef}: task,`)
    }

    it("renders in an optimize entry base as well as the capacity delta", async () => {
        assert.equal(await rendersRegion(), true, "control: it renders without the condition")
        assert.equal(
            await rendersRegion((s) => {
                s.phaseReason = "optimization-checkpoint"
                s.managementListInitialized = false
                s.entryListLines = []
            }),
            true,
        )
    })

    it("does NOT render once STAGED — the region arm of the staged-target filter", async () => {
        assert.equal(await rendersRegion(), true, "control: it renders without the condition")
        assert.equal(
            await rendersRegion((s, ctx) => {
                const entry = s.asyncRegionListMap.get(ctx.regionRef)
                stageOperation(s, {
                    tool: "prune",
                    regions: [
                        {
                            regionKey: entry.regionKey,
                            parentMessageId: ctx.messages[2].info.id,
                            partId: ctx.messages[2].parts[0].id,
                            region: "task_result",
                            beforeTokens: entry.tokens,
                            afterTokens: 0,
                        },
                    ],
                    plannedDelta: entry.tokens,
                    origins: new Map(),
                } as any)
            }),
            false,
        )
    })

    it("a granted journal body remains renderable while a journal prune does not", async () => {
        assert.equal(await rendersRegion(), true, "control: it renders without the condition")
        assert.equal(
            await rendersRegion((s, ctx) => {
                const entry = s.asyncRegionListMap.get(ctx.regionRef)
                s.manage.regionRevisions[entry.regionKey] = [
                    {
                        representation: { kind: "extract-distill", text: "REFINED" },
                        commit: { kind: "legacy-message", messageId: ctx.messages[2].info.id },
                        source: "extract-distill",
                    } as any,
                ]
            }),
            true,
            "journal-body is grant-aware and re-refinable",
        )
        assert.equal(
            await rendersRegion((s, ctx) => {
                const entry = s.asyncRegionListMap.get(ctx.regionRef)
                s.manage.regionRevisions[entry.regionKey] = [
                    {
                        representation: { kind: "prune" },
                        commit: { kind: "legacy-message", messageId: ctx.messages[2].info.id },
                        source: "prune",
                    } as any,
                ]
            }),
            false,
            "journal-prune has no live body",
        )
    })

    /**
     * Adversarial audit F3. `renderableRegionRef` filtered staged and revised regions but not
     * WITHHELD ones, so during an overflow phase the delta advertised
     * `msgNNNN-task_result … (~N tokens)` at the raw body size captured at promotion — for
     * content the model was at that moment paying a ~100-token notice for — and any body
     * operation on it rejected as bodyless. The exclusion is class-specific, NOT symmetry: a
     * withheld tool OUTPUT stays listed and stays genuinely manageable, because the body tools
     * read its raw bytes from host session storage. A region has no such arm.
     */
    it("does NOT render while overflow is withholding it — the bodyless arm", async () => {
        assert.equal(await rendersRegion(), true, "control: it renders without the condition")
        assert.equal(
            await rendersRegion((s, ctx) => {
                const entry = s.asyncRegionListMap.get(ctx.regionRef)
                // Both halves, as §5.2 requires them to travel: a key with no metadata is a
                // shape decode refuses, so seeding one alone would test an unreachable state.
                s.overflowWithheldRegionKeys.add(entry.regionKey)
                s.overflowWithheldRegions.set(entry.regionKey, {
                    parentSessionId: PARENT,
                    parentMessageId: ctx.messages[2].info.id,
                    partId: ctx.messages[2].parts[0].id,
                    region: "task_result",
                    childSessionId: CHILD,
                    estimatedTokens: entry.tokens,
                })
            }),
            false,
        )
    })

    it("does NOT render when the callback message is gone — the presence arm", async () => {
        assert.equal(await rendersRegion(), true, "control: it renders without the condition")
        assert.equal(
            await rendersRegion((_s, ctx) => ctx.messages.filter((_: any, i: number) => i !== 2)),
            false,
        )
    })

    it("an UNPROMOTED callback never enumerates, so it never renders", async () => {
        assert.equal(await rendersRegion(), true, "control: promotion is what makes it render")

        const { messages, state, regionRef } = conversation()
        enterCapacityPhase(state)
        assert.equal(state.asyncRegionListMap.size, 0)
        const view = [...messages]
        injectWithRegionEvidence(state, makeConfig(), view, messages)
        assert.equal(injectedText(view).includes(regionRef), false)
    })
})

describe("CP-ctx-054 post-audit region evidence supply", () => {
    const hookLogger: any = {
        info() {},
        debug() {},
        warn() {},
        error() {},
        async saveContext() {},
        forSession() {
            return hookLogger
        },
    }

    async function runProductionEntry(reason: "overflow" | "capacity-threshold") {
        const { messages, state } = conversation()
        const config = makeConfig()
        config.compactionAuto = false
        config.snapshots = "off"
        config.manageNotification = "off"
        config.tools.settings.protectedTools = []
        config.tools.compress.protectedTools = []
        config.contextAwareness.stepProtection = 0
        config.contextAwareness.thresholds = { advisory: 0, managementPhase: 0, critical: 0 }
        config.contextAwareness.overflowProtection.safetyMargin = 0
        config.contextAwareness.overflowProtection.operationalRoom = 0

        state.contextAwareness.activated = true
        state.resolvedMode = "cyclic"
        state.modelContextLimit = reason === "overflow" ? 4_000 : 1_000_000
        state.modelInputLimit = state.modelContextLimit
        state.contextAwareness.usableCapacity = state.modelContextLimit
        state.contextAwareness.lastTokenCount = reason === "overflow" ? 3_900 : 1_000
        state.contextAwareness.lastUsagePct = reason === "overflow" ? 98 : 1
        state.accumulationAnchor = state.contextAwareness.lastTokenCount
        state.lastUserMessageId = messages[2].info.id

        if (reason === "capacity-threshold") {
            state.contextAwareness.managementPhaseActive = true
            state.phaseReason = "capacity-threshold"
        } else {
            state.contextAwareness.managementPhaseActive = false
            state.phaseReason = null
            const lastAssistant = messages.at(-1)
            lastAssistant.info.tokens = {
                input: 3_900,
                output: 0,
                reasoning: 0,
                cache: { read: 0, write: 0 },
            }
            lastAssistant.parts.push({
                id: partId(),
                type: "tool",
                tool: "read",
                callID: "toolu_overflow_supplier",
                state: {
                    status: "completed",
                    input: { filePath: "/tmp/reproducible.txt" },
                    output: "R".repeat(50_000),
                },
            })
        }

        const storageMessages = structuredClone(messages)
        const client: any = {
            session: {
                messages: async () => ({ data: storageMessages }),
                prompt: async () => ({}),
            },
            tui: { showToast: async () => ({}) },
        }
        const handler = createChatMessageTransformHandler(
            client,
            new Map([[PARENT, state]]),
            hookLogger,
            config,
        )
        await handler({}, { messages })

        const callbackRef = state.messageRefs.byRawId.get(storageMessages[2].info.id)
        assert.ok(callbackRef)
        return { state, regionRef: `${callbackRef}-task_result` }
    }

    it("supplies storage evidence after a fresh overflow entry captures its frozen base", async () => {
        const { state, regionRef } = await runProductionEntry("overflow")
        assert.equal(state.phaseReason, "overflow")
        assert.equal(state.managementListInitialized, true)
        assert.ok(state.entryListLines.some((entry: any) => entry.ref === regionRef))
    })

    it("keeps the already-working capacity-entry supplier as a positive control", async () => {
        const { state, regionRef } = await runProductionEntry("capacity-threshold")
        assert.equal(state.phaseReason, "capacity-threshold")
        assert.ok(state.entryListLines.some((entry: any) => entry.ref === regionRef))
    })

    function capturedRegion() {
        const ctx = conversation()
        const config = makeConfig()
        config.tools.settings.protectedTools = []
        config.tools.compress.protectedTools = []
        ctx.state.contextAwareness.activated = true
        ctx.state.phaseReason = "optimization-checkpoint"
        ctx.state.managementListInitialized = false
        ctx.state.manageableIdMapFrozen = false
        const first = [...ctx.messages]
        injectWithRegionEvidence(ctx.state, config, first, ctx.messages)
        const line = ctx.state.entryListLines.find((entry: any) => entry.ref === ctx.regionRef)?.line
        assert.ok(line)
        return { ...ctx, config, line }
    }

    it("retains an already-proven frozen line on transient failure but never mints a fresh one", () => {
        const ctx = capturedRegion()
        const failed = [...ctx.messages]
        insertManagementContext(ctx.state, ctx.config, noopLogger, failed, undefined, true)
        assert.ok(injectedText(failed).includes(ctx.line))
        assert.equal(
            ctx.state.entryListLines.find((entry: any) => entry.ref === ctx.regionRef)?.line,
            ctx.line,
        )

        const fresh = conversation()
        fresh.state.contextAwareness.activated = true
        fresh.state.phaseReason = "optimization-checkpoint"
        const freshConfig = makeConfig()
        freshConfig.tools.settings.protectedTools = []
        freshConfig.tools.compress.protectedTools = []
        const freshView = [...fresh.messages]
        insertManagementContext(fresh.state, freshConfig, noopLogger, freshView, undefined, true)
        assert.equal(fresh.state.asyncRegionListMap.size, 0)
        assert.equal(injectedText(freshView).includes(fresh.regionRef), false)
    })

    it("applies staged, managed-form, withheld, and missing-parent invalidators despite failure", () => {
        const cases: Array<(ctx: any) => any[]> = [
            (ctx) => {
                const entry = ctx.state.asyncRegionListMap.get(ctx.regionRef)
                stageOperation(ctx.state, {
                    tool: "prune",
                    regions: [{ regionKey: entry.regionKey }],
                    plannedDelta: entry.tokens,
                    origins: new Map(),
                } as any)
                return [...ctx.messages]
            },
            (ctx) => {
                const entry = ctx.state.asyncRegionListMap.get(ctx.regionRef)
                ctx.state.manage.regionRevisions[entry.regionKey] = [
                    { representation: { kind: "prune" } } as any,
                ]
                return [...ctx.messages]
            },
            (ctx) => {
                const entry = ctx.state.asyncRegionListMap.get(ctx.regionRef)
                const callback = ctx.messages[2]
                ctx.state.manage.regionRevisions[entry.regionKey] = [
                    { representation: { kind: "extract-distill", text: "distilled" } } as any,
                ]
                ctx.state.manage.regionEvidence[entry.regionKey] = {
                    target: asyncRegionTargetFor({
                        parentMessageId: callback.info.id,
                        partId: callback.parts[0].id,
                        region: "task_result",
                    }),
                } as any
                return [...ctx.messages]
            },
            (ctx) => {
                const entry = ctx.state.asyncRegionListMap.get(ctx.regionRef)
                ctx.state.overflowWithheldRegionKeys.add(entry.regionKey)
                return [...ctx.messages]
            },
            (ctx) => ctx.messages.filter((_: any, index: number) => index !== 2),
        ]

        for (const invalidate of cases) {
            const ctx = capturedRegion()
            const failed = invalidate(ctx)
            insertManagementContext(ctx.state, ctx.config, noopLogger, failed, undefined, true)
            assert.equal(injectedText(failed).includes(ctx.regionRef), false)
        }

        const granted = capturedRegion()
        const entry = granted.state.asyncRegionListMap.get(granted.regionRef)
        const callback = granted.messages[2]
        const target = asyncRegionTargetFor({
            parentMessageId: callback.info.id,
            partId: callback.parts[0].id,
            region: "task_result",
        })
        granted.state.manage.regionRevisions[entry.regionKey] = [
            { representation: { kind: "extract-distill", text: "distilled" } } as any,
        ]
        granted.state.manage.regionEvidence[entry.regionKey] = { target } as any
        granted.state.promotedCallIds.add(
            regionGrantKey(callback.info.id, callback.parts[0].id, "task_result"),
        )
        const failed = [...granted.messages]
        insertManagementContext(granted.state, granted.config, noopLogger, failed, undefined, true)
        assert.ok(injectedText(failed).includes(granted.line))
    })

    it("lets later successful evidence decide negative or preserve the exact survivor bytes", () => {
        const negative = capturedRegion()
        const failed = [...negative.messages]
        insertManagementContext(negative.state, negative.config, noopLogger, failed, undefined, true)
        const negativeView = [...negative.messages]
        insertManagementContext(
            negative.state,
            negative.config,
            noopLogger,
            negativeView,
            regionInput(
                negative.state,
                negative.messages,
                negative.messages.filter((_: any, index: number) => index !== 2),
            ),
        )
        assert.equal(injectedText(negativeView).includes(negative.regionRef), false)

        const positive = capturedRegion()
        const failedPositive = [...positive.messages]
        insertManagementContext(
            positive.state,
            positive.config,
            noopLogger,
            failedPositive,
            undefined,
            true,
        )
        const recovered = [...positive.messages]
        injectWithRegionEvidence(positive.state, positive.config, recovered, positive.messages)
        assert.ok(injectedText(recovered).includes(positive.line))
        assert.equal(
            positive.state.entryListLines.find((entry: any) => entry.ref === positive.regionRef)?.line,
            positive.line,
        )
    })
})
