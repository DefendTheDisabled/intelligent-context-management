/**
 * CP-ctx-064 — ignored user text and stored-only coarse rows.
 *
 * This suite drives the real producer and the real observation pipeline. The defect came from two
 * individually plausible consumers answering different questions about one stored notification;
 * hand-building only the final spine would preserve that mistake. Each confusable control below
 * therefore starts no later than the source fact that distinguishes it.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { sendIgnoredMessage } from "../lib/ui/notification.js"
import { assignMessageRefs } from "./message-refs-fixture.js"
import { createSessionState } from "../lib/state/state.js"
import { censusComposition, decideObservationCounter } from "../lib/messages/context-observation.js"
import { buildObservationSpine } from "../lib/messages/observation-spine.js"
import {
    buildScope,
    handleEnumerate,
    liveMemberKeys,
    resolveMessageSet,
    type EnumerateSelector,
} from "../lib/commands/enumerate.js"
import {
    admitStructuralCandidate,
    classifyAsyncCallbacks,
} from "../lib/messages/async-task-return.js"
import { callbackVerdictsFrom } from "../lib/messages/topology-adapter.js"
import { generateStableId } from "../lib/messages/utils.js"
import { buildSearchContext, resolveBoundaryIds } from "../lib/tools/compress-utils.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const CALLBACK_FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const CHILD: string = CALLBACK_FIXTURE.childSessionId
let sceneCounter = 0

const nextSession = () => `ses_cp064_${String(++sceneCounter).padStart(4, "0")}`
const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

function makeConfig(): any {
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            managementPhaseActive: true,
            managementCycleCount: 0,
            stepProtection: 4,
            positionHints: true,
            promotion: { enabled: true },
        },
        tools: {
            settings: { protectedTools: [] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: [] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: false,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

const textPart = (
    sessionID: string,
    messageID: string,
    id: string,
    text: string,
    over: any = {},
): any => ({
    id,
    messageID,
    sessionID,
    type: "text",
    text,
    ...over,
})

const userMessage = (sessionID: string, id: string, parts: any[]): any => ({
    info: {
        id,
        sessionID,
        role: "user",
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1 },
    },
    parts,
})

const assistantMessage = (sessionID: string, id: string, parts: any[]): any => ({
    info: { id, sessionID, role: "assistant", time: { created: 2 } },
    parts,
})

async function ignoredNotification(sessionID: string, messageID = "m_ignored"): Promise<any> {
    let request: any = null
    await sendIgnoredMessage(
        {
            session: {
                prompt: async (value: any) => {
                    request = value
                },
            },
        },
        sessionID,
        "Executed management queue — 2 ops; total context recovered.",
        { agent: "build", providerId: "anthropic", modelId: "claude-opus-5", variant: "max" },
        noopLogger,
    )
    assert.ok(request, "FIXTURE GUARD: the real producer must call session.prompt")
    const produced = request.body.parts[0]
    return userMessage(sessionID, messageID, [
        { ...produced, id: `${messageID}_p`, messageID, sessionID },
    ])
}

interface CaptureOptions {
    activeBlocks?: Map<number, any>
    callbacks?: readonly any[]
    refsBefore?: readonly any[]
}

function capture(presented: any[], options: CaptureOptions = {}) {
    const sessionID = presented[0]?.info?.sessionID ?? nextSession()
    const state: any = createSessionState()
    state.sessionId = sessionID
    state.transformGeneration++
    state.currentStep = 99
    state.contextAwareness.managementPhaseActive = true
    assignMessageRefs(state, [...(options.refsBefore ?? presented)] as any)

    const activeTable = new Map()
    const census = censusComposition({
        messages: presented,
        activeTable,
        activeBlocks: options.activeBlocks ?? new Map(),
        callbacks: options.callbacks ?? [],
        managedRegionKeys: new Set<string>(),
        withheldRegionKeys: new Set<string>(),
    })
    const spine: any = buildObservationSpine({
        protection: LEGACY_MANAGED_PROTECTION,
        transformGeneration: state.transformGeneration,
        presented,
        census,
        activeTable,
        decision: decideObservationCounter(state),
    })
    assert.equal(
        spine.kind,
        "available",
        "FIXTURE GUARD: the walk and counter must both complete, or row assertions observe nothing",
    )
    state.observationSpine = spine
    state.presentationCoordinate = {
        transformGeneration: state.transformGeneration,
        indexById: new Map(presented.map((message, index) => [message.info.id, index])),
        total: presented.length,
    }
    return { state, census, spine, config: makeConfig() }
}

function runEnumerate(scene: ReturnType<typeof capture>, args: string[] = []) {
    return handleEnumerate({ state: scene.state, config: scene.config, logger: noopLogger, args })
}

const selector = (over: Partial<EnumerateSelector> = {}): EnumerateSelector => ({
    klass: null,
    messageSet: [],
    managedOnly: false,
    bands: [],
    sort: "position",
    limit: null,
    ...over,
})

const rowFor = (spine: any, id: string): any => {
    const row = spine.messages.find((message: any) => message.messageId === id)
    assert.ok(row, `FIXTURE GUARD: missing spine row for ${id}`)
    return row
}

const refFor = (state: any, id: string): string => {
    const ref = state.messageRefs.byRawId.get(id)
    assert.ok(ref, `FIXTURE GUARD: ${id} received no internal ref`)
    return ref
}

const callbackBytes = (name: string): string => {
    const found = CALLBACK_FIXTURE.cases.find((entry: any) => entry.name === name)
    assert.ok(found, `FIXTURE GUARD: callback fixture ${name} is missing`)
    return found.text
}

function callbackScene(ignored: boolean) {
    const sessionID = nextSession()
    const sourceCall = "toolu_cp064_task"
    const human = userMessage(sessionID, "m_human", [
        textPart(sessionID, "m_human", "p_human", "Do the delegated analysis."),
    ])
    const task = assistantMessage(sessionID, "m_task", [
        { id: "p_step", messageID: "m_task", sessionID, type: "step-start" },
        {
            id: "prt_task",
            messageID: "m_task",
            sessionID,
            type: "tool",
            tool: "task",
            callID: sourceCall,
            state: {
                status: "completed",
                input: { description: "run the analysis" },
                metadata: {
                    background: true,
                    sessionId: CHILD,
                    jobId: CHILD,
                    parentSessionId: sessionID,
                },
                output: callbackBytes("running.started"),
            },
        },
    ])
    const callback = userMessage(sessionID, "m_callback", [
        textPart(sessionID, "m_callback", "prt_callback", callbackBytes("completed.plain"), {
            synthetic: true,
            ...(ignored ? { ignored: true } : {}),
        }),
    ])
    return { messages: [human, task, callback], callback }
}

describe("CP-ctx-064 producer and served-composition boundary", () => {
    it("captures the real no-reply notification shape", async () => {
        const sessionID = nextSession()
        let request: any = null
        await sendIgnoredMessage(
            {
                session: {
                    prompt: async (value: any) => {
                        request = value
                    },
                },
            },
            sessionID,
            "Executed management queue — one operation.",
            { agent: "build" },
            noopLogger,
        )

        assert.ok(request, "the producer called session.prompt")
        assert.equal(request.path.id, sessionID)
        assert.equal(request.body.noReply, true)
        assert.equal(request.body.parts.length, 1)
        assert.equal(request.body.parts[0].type, "text")
        assert.ok(request.body.parts[0].text.length > 0)
        assert.equal(request.body.parts[0].ignored, true)
    })

    it("excludes ignored USER text while retaining every confusable served row", async () => {
        const sessionID = nextSession()
        const hidden = await ignoredNotification(sessionID, "m_hidden")
        const empty = userMessage(sessionID, "m_empty", [])
        const mixed = userMessage(sessionID, "m_mixed", [
            textPart(sessionID, "m_mixed", "p_mixed_hidden", "MIXED IGNORED", { ignored: true }),
            textPart(sessionID, "m_mixed", "p_mixed_visible", "MIXED VISIBLE"),
        ])
        const visible = userMessage(sessionID, "m_visible", [
            textPart(sessionID, "m_visible", "p_visible", "VISIBLE USER"),
        ])
        const file = userMessage(sessionID, "m_file", [
            {
                id: "p_file",
                messageID: "m_file",
                sessionID,
                type: "file",
                mime: "image/png",
                url: "data:image/png;base64,AA==",
            },
        ])
        // `ignored` has no assistant-side serialization meaning. This is the control that kills a
        // broad part filter which happens to pass the ordinary user dataset.
        const assistant = assistantMessage(sessionID, "m_assistant", [
            textPart(sessionID, "m_assistant", "p_assistant_text", "ASSISTANT TEXT", {
                ignored: true,
            }),
            {
                id: "p_reason",
                messageID: "m_assistant",
                sessionID,
                type: "reasoning",
                text: "ASSISTANT REASONING",
                ignored: true,
            },
        ])
        const scene = capture([hidden, empty, mixed, visible, file, assistant])
        const texts = scene.census.units.map((unit: any) => unit.text)

        assert.ok(
            !texts.includes(hidden.parts[0].text),
            "ignored notification text reached the census",
        )
        assert.ok(!texts.includes("MIXED IGNORED"), "ignored sibling text reached the census")
        assert.ok(texts.includes("MIXED VISIBLE"), "served mixed sibling was lost")
        assert.ok(texts.includes("VISIBLE USER"), "ordinary visible user was lost")
        assert.ok(
            texts.includes("ASSISTANT TEXT"),
            "the user-only guard widened onto assistant text",
        )
        assert.ok(texts.includes("ASSISTANT REASONING"), "assistant reasoning was lost")
        assert.ok(
            scene.census.nonText.some((item: any) => item.messageId === "m_file"),
            "file inventory was lost",
        )

        assert.equal(rowFor(scene.spine, "m_hidden").storedOnlyUser, true)
        assert.equal(rowFor(scene.spine, "m_empty").storedOnlyUser, true)
        for (const id of ["m_mixed", "m_visible", "m_file", "m_assistant"])
            assert.equal(
                rowFor(scene.spine, id).storedOnlyUser,
                false,
                `${id} was misclassified stored-only`,
            )
        assert.equal(
            rowFor(scene.spine, "m_file").total,
            0,
            "FIXTURE GUARD: file row must kill a zero-total proxy",
        )

        const result = runEnumerate(scene)
        assert.equal(result.success, true)
        assert.ok(
            !result.message.includes(refFor(scene.state, "m_hidden")),
            "phantom notification row survived",
        )
        assert.ok(
            !result.message.includes(refFor(scene.state, "m_empty")),
            "empty stored-only row survived",
        )
        for (const id of ["m_mixed", "m_visible", "m_file", "m_assistant"])
            assert.ok(
                result.message.includes(refFor(scene.state, id)),
                `${id} disappeared from the coarse view`,
            )
    })
})

describe("CP-ctx-064 complete coordinate and corrected outward scope", () => {
    it("retains refs/selectors/positions while default scope and live keys omit the same rows", async () => {
        const sessionID = nextSession()
        const before = userMessage(sessionID, "m_before", [
            textPart(sessionID, "m_before", "p_before", "BEFORE"),
        ])
        const hidden = await ignoredNotification(sessionID, "m_hidden")
        const after = assistantMessage(sessionID, "m_after", [
            textPart(sessionID, "m_after", "p_after", "AFTER"),
        ])
        const tail = assistantMessage(sessionID, "m_tail", [
            textPart(sessionID, "m_tail", "p_tail", "TAIL"),
        ])
        const scene = capture([before, hidden, after, tail])
        const beforeRef = refFor(scene.state, "m_before")
        const hiddenRef = refFor(scene.state, "m_hidden")
        const afterRef = refFor(scene.state, "m_after")

        assert.deepEqual(
            scene.spine.messageIds,
            ["m_before", "m_hidden", "m_after", "m_tail"],
            "the physical coordinate narrowed with the outward view",
        )
        assert.deepEqual([beforeRef, hiddenRef, afterRef], ["msg0000", "msg0001", "msg0002"])

        const resolved = resolveMessageSet(
            [{ from: hiddenRef, to: afterRef }],
            scene.spine,
            scene.state,
        )
        assert.equal(resolved.error, null, "stored-only endpoint stopped resolving read-only")
        assert.deepEqual(
            [...resolved.ids!],
            ["m_hidden", "m_after"],
            "inclusive physical range narrowed",
        )

        const scope = buildScope(scene.spine, selector(), scene.state)
        const live = liveMemberKeys(scene.spine, "messages")
        assert.deepEqual(scope.members, ["m_before", "m_after", "m_tail"])
        assert.deepEqual([...live], scope.members, "opening scope and continuation keys disagree")

        const selected = runEnumerate(scene, [`${hiddenRef}..${afterRef}`])
        assert.equal(selected.success, true, "stored-only endpoint was rejected")
        assert.ok(
            !selected.message.includes(hiddenRef),
            "stored-only row returned through the default view",
        )
        assert.ok(selected.message.includes(afterRef), "served range member was lost")

        const first = runEnumerate(scene, ["--limit", "1"])
        const cursor = /--after (\S+)/.exec(first.message)?.[1]
        assert.ok(cursor, "FIXTURE GUARD: bounded default query produced no cursor")
        const second = runEnumerate(scene, ["--after", cursor!])
        assert.equal(second.success, true)
        assert.ok(!first.message.includes(hiddenRef) && !second.message.includes(hiddenRef))
        assert.ok(
            second.message.includes(afterRef),
            "continuation did not advance through corrected members",
        )
    })

    it("normalizes a compress boundary naming the stored-only row, and still refuses an unavailable ID", async () => {
        const sessionID = nextSession()
        const before = userMessage(sessionID, "m_before", [
            textPart(sessionID, "m_before", "p_before", "BEFORE"),
        ])
        const hidden = await ignoredNotification(sessionID, "m_hidden")
        const after = assistantMessage(sessionID, "m_after", [
            textPart(sessionID, "m_after", "p_after", "AFTER"),
        ])
        const scene = capture([before, hidden, after])
        const search = buildSearchContext(scene.state, [before, hidden, after])

        // CP-ctx-082 C1 superseded CP-064's "must not loosen" pin: the stored-only row is still
        // never a boundary itself, but an endpoint naming it moves inward, within the named
        // interval, to the first boundary-admitted row.
        const normalized = resolveBoundaryIds(
            search,
            scene.state,
            refFor(scene.state, "m_hidden"),
            refFor(scene.state, "m_after"),
        )
        assert.equal(normalized.startReference.messageId, "m_after")
        assert.deepEqual(normalized.normalized, [
            {
                side: "start",
                named: refFor(scene.state, "m_hidden"),
                used: refFor(scene.state, "m_after"),
                skipped: 1,
            },
        ])
        // The refusal control: a genuinely unavailable ID keeps today's refusal.
        assert.throws(
            () => resolveBoundaryIds(search, scene.state, "msg0099", refFor(scene.state, "m_after")),
            /^Error: startId msg0099 is not available in the current conversation context\. Choose an injected ID visible in context\.$/,
        )
        // Naming only the stored-only row is an interval with nothing shown in it.
        assert.throws(
            () =>
                resolveBoundaryIds(
                    search,
                    scene.state,
                    refFor(scene.state, "m_hidden"),
                    refFor(scene.state, "m_hidden"),
                ),
            /^Error: Compress failed: none of the messages from msg\d{4} to msg\d{4} is shown to you \(they are hidden records, such as ICM receipts\), so the range holds nothing to compress\./,
        )
        const positive = resolveBoundaryIds(
            search,
            scene.state,
            refFor(scene.state, "m_before"),
            refFor(scene.state, "m_after"),
        )
        assert.equal(positive.startReference.messageId, "m_before")
        assert.equal(positive.endReference.messageId, "m_after")
    })
})

describe("CP-ctx-064 callback ownership remains source-driven", () => {
    it("retains a genuine synthetic non-ignored callback as region composition", () => {
        const { messages, callback } = callbackScene(false)
        const classifications = classifyAsyncCallbacks(messages)
        const outcome: any = classifications.get(callback.info.id)
        assert.equal(
            outcome?.kind,
            "classified",
            `FIXTURE GUARD: callback was declined (${outcome?.reason})`,
        )
        const verdicts = callbackVerdictsFrom(classifications)
        assert.equal(verdicts.length, 1)
        const scene = capture(messages, { callbacks: verdicts })

        assert.equal(rowFor(scene.spine, callback.info.id).storedOnlyUser, false)
        assert.ok(
            scene.census.units.some((unit: any) => unit.channel === "callback-region"),
            "genuine callback no longer owns a region",
        )
        assert.ok(
            buildScope(scene.spine, selector(), scene.state).members.includes(callback.info.id),
        )
    })

    it("drops an ignored callback-lookalike before callback or prose ownership", () => {
        const { messages, callback } = callbackScene(true)
        const admission = admitStructuralCandidate(callback, callback.parts[0])
        assert.deepEqual(
            admission,
            { kind: "rejected", reason: "ignored-part" },
            "FIXTURE GUARD: the real classifier gate must reject this part for the intended reason",
        )
        const classifications = classifyAsyncCallbacks(messages)
        const outcome: any = classifications.get(callback.info.id)
        assert.equal(
            outcome,
            undefined,
            "ordinary structural rejects stay absent from the callback map",
        )
        const verdicts = callbackVerdictsFrom(classifications)
        assert.equal(verdicts.length, 0, "ignored callback produced a verdict")
        const scene = capture(messages, { callbacks: verdicts })

        assert.equal(rowFor(scene.spine, callback.info.id).storedOnlyUser, true)
        assert.ok(
            !scene.census.units.some((unit: any) => unit.owner.messageId === callback.info.id),
            "ignored callback-lookalike was re-attributed to prose",
        )
        assert.ok(
            !buildScope(scene.spine, selector(), scene.state).members.includes(callback.info.id),
        )
    })
})

describe("CP-ctx-064 generated carriers stay in both composition views", () => {
    const summary = { blockId: 7, anchorMessageId: "m_anchor", summary: "THE CERTIFIED SUMMARY" }
    const carrierId = generateStableId("msg_icm_summary", summary.anchorMessageId)
    const carrierPartId = generateStableId("prt_icm_summary", summary.anchorMessageId)

    const carrier = (sessionID: string, text = summary.summary): any =>
        userMessage(sessionID, carrierId, [
            textPart(sessionID, carrierId, carrierPartId, text, { synthetic: true }),
        ])

    it("retains a certified carrier coarse row with block mass and its bN row", () => {
        const sessionID = nextSession()
        const visible = userMessage(sessionID, "m_visible", [
            textPart(sessionID, "m_visible", "p_visible", "VISIBLE"),
        ])
        const generated = carrier(sessionID)
        // Production assigns refs before applyManagement inserts this carrier.
        const scene = capture([generated, visible], {
            refsBefore: [visible],
            activeBlocks: new Map([[summary.blockId, summary]]),
        })
        const row = rowFor(scene.spine, carrierId)

        assert.equal(
            scene.state.messageRefs.byRawId.has(carrierId),
            false,
            "carrier unexpectedly received msgNNNN",
        )
        assert.equal(
            row.storedOnlyUser,
            false,
            "ICM ownership was mistaken for stored-only host data",
        )
        assert.equal(row.blockCount, 1)
        assert.ok(row.columns.blocks > 0)
        const messages = runEnumerate(scene)
        const blocks = runEnumerate(scene, ["blocks"])
        assert.ok(messages.message.includes(carrierId), "certified carrier coarse row disappeared")
        assert.match(messages.message, /blocks ~/)
        assert.match(blocks.message, /\bb7\b/, "block class address disappeared")
    })

    it("retains an unattributed zero-valued carrier, killing a total===0 proxy", () => {
        const sessionID = nextSession()
        const visible = userMessage(sessionID, "m_visible", [
            textPart(sessionID, "m_visible", "p_visible", "VISIBLE"),
        ])
        const mismatched = carrier(sessionID, "TEXT THAT DOES NOT MATCH")
        const scene = capture([mismatched, visible], {
            refsBefore: [visible],
            activeBlocks: new Map([[summary.blockId, summary]]),
        })
        const row = rowFor(scene.spine, carrierId)

        assert.equal(
            scene.census.unattributed.length,
            1,
            "FIXTURE GUARD: carrier mismatch was not disclosed",
        )
        assert.equal(scene.census.units.length, 1, "only the visible user's prose should be valued")
        assert.equal(
            row.total,
            0,
            "FIXTURE GUARD: the carrier must discriminate against numeric filtering",
        )
        assert.equal(row.storedOnlyUser, false)
        assert.ok(
            runEnumerate(scene).message.includes(carrierId),
            "zero-valued provider-visible carrier disappeared",
        )
    })
})
