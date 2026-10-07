import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, it } from "node:test"
import {
    deepCloneConfig,
    defaultConfig,
    resolveEnrolledContextAwarenessPolicy,
} from "../lib/config"
import { createChatMessageTransformHandler, updateContextUsage } from "../lib/hooks"
import { createExecuteTool } from "../lib/tools/execute"
import { createPruneTool } from "../lib/tools/prune"
import { __setPhysicalWriteForTests } from "../lib/state/persistence"
import {
    createTestSessionState,
    recordAliasProvenance,
    establishTestOrdinaryEpoch,
} from "./ordinary-epoch-fixture"
import type { NoticeStoreInput, RequestOnlyPolicy } from "../lib/request-context"
import { compoundRefFragmentKind } from "../lib/messages/utils"

const model = { providerID: "unknown-provider", modelID: "unknown-model" }
const identity = { providerId: model.providerID, modelId: model.modelID, apiModelId: model.modelID }
const logger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}

function user(id: string, sessionID: string): any {
    return {
        info: { id, sessionID, role: "user", time: { created: 1 }, agent: "gap-agent", model },
        parts: [{ id: `p_${id}`, type: "text", text: "Continue the work." }],
    }
}

function response(id: string, sessionID: string, count?: number): any {
    return {
        info: {
            id,
            sessionID,
            role: "assistant",
            time: { created: 2 },
            providerID: model.providerID,
            modelID: model.modelID,
            ...(count === undefined
                ? {}
                : {
                      tokens: {
                          input: count - 10,
                          output: 10,
                          reasoning: 0,
                          cache: { read: 0, write: 0 },
                      },
                      finish: "tool-calls",
                  }),
        },
        parts:
            count === undefined
                ? []
                : [{ id: `p_${id}`, type: "text", text: "A completed provider step." }],
    }
}

function addTargets(h: ReturnType<typeof harness>) {
    const owner = response(`targets_${h.state.sessionId}`, h.state.sessionId!)
    owner.parts = [0, 1].flatMap((index) => [
        { id: `step_${h.state.sessionId}_${index}`, type: "step-start" },
        {
            id: `target_part_${h.state.sessionId}_${index}`,
            type: "tool",
            tool: "read",
            callID: targetCallID(h, index),
            state: {
                status: "completed",
                input: { filePath: `public-fixture-${index}.md` },
                output: "Retained evidence from a file.\n".repeat(100),
                time: { start: 1, end: 2 },
            },
        },
    ])
    h.raw.push(owner)
    return owner
}

const targetCallID = (h: ReturnType<typeof harness>, index: number) =>
    `toolu_01${index}ICM${h.state.sessionId!.replace(/[^A-Za-z0-9]/g, "")}`

async function openBelowCapacity(h: ReturnType<typeof harness>, count = 500_000) {
    addTargets(h)
    const seed = await h.prepare()
    seed.complete(count)
    // Seed an already admitted manual phase; the transition UNDER TEST is the real execute
    // close while a real prune is awaiting. Never seed a staged operation or its outcome.
    h.state.contextAwareness.managementPhaseActive = true
    h.state.phaseReason = "optimization-checkpoint"
    h.state.managementPhaseEntryThisStep = true
    const entry = await h.prepare()
    assert.equal(h.state.contextAwareness.managementPhaseActive, true)
    assert.equal(entry.notices.length, 1)
    assert.match(entry.notices[0].text, /ICM · MANAGEMENT PHASE/)
    entry.complete(count)
    const stageResponse = await h.prepare()
    stageResponse.complete(count)
    return stageResponse
}

async function beginPruneAwait(h: ReturnType<typeof harness>, authorID: string) {
    const callID = `toolu_01PRUN${h.state.sessionId!.replace(/[^A-Za-z0-9]/g, "")}`
    const target = targetCallID(h, 0)
    const ref = [...h.state.manageableIdMap.entries()].find(([, id]) => id === target)?.[0]
    assert.ok(ref, "real entry map admits the earlier target")
    assert.equal(compoundRefFragmentKind(ref), "call-id", "not an async-region-shaped synthetic ID")
    const author = h.raw.find((m) => m.info.id === authorID)!
    author.parts.push({
        id: `prune_part_${h.state.sessionId}`,
        type: "tool",
        tool: "prune",
        callID,
        state: { status: "running", input: { ids: [ref] }, time: { start: 4 } },
    })
    let entered!: () => void
    let release!: () => void
    const insideFetch = new Promise<void>((resolve) => {
        entered = resolve
    })
    const pendingFetch = new Promise<void>((resolve) => {
        release = resolve
    })
    h.pauseFetch(async () => {
        entered()
        await pendingFetch
    })
    const pending = createPruneTool(h.toolContext).execute({ ids: [ref] }, {
        sessionID: h.state.sessionId,
        messageID: authorID,
        callID,
    } as any)
    await Promise.race([
        insideFetch,
        pending.then(() => assert.fail("stage returned without awaiting real session.messages")),
    ])
    assert.equal(h.state.stagedOps.length, 0, "entered staging, no commit yet")
    return { pending, release, author, toolPart: author.parts.at(-1), ref }
}

/** A fake H2, not a host database/barrier. Allocate the current response in storage, but omit it
 * from this preparation's loaded array. The writer places its notice after that response and never
 * mutates the current request; only the next preparation loads it (CP-ocp-048 §3.2). */
function harness(label: string, interval = 0, delivery: RequestOnlyPolicy = "refuse") {
    const config = deepCloneConfig(defaultConfig)
    config.snapshots = "off"
    config.contextAwareness.mode = "compact"
    config.contextAwareness.accumulationInterval.compact = interval
    config.contextAwareness.accumulationInterval.optimize = interval
    config.contextAwareness.thresholds = { advisory: 60, managementPhase: 90, critical: 95 }
    config.contextAwareness.hardFloor.enabled = false
    config.contextAwareness.overflowProtection.enabled = false
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    config.tools.settings.protectedTools = []
    config.tools.prune.permission = "allow"
    const state = establishTestOrdinaryEpoch(createTestSessionState(), identity)
    state.sessionId = `ses_gap_${label}`
    state.agentName = "gap-agent"
    state.resolvedMode = "compact"
    state.modelContextLimit = 1_000_000
    state.modelInputLimit = 1_000_000
    state.modelLimitsFor = { ...identity }
    state.contextAwareness.usableCapacity = 968_000
    state.contextAwareness.activated = true
    state.contextAwareness.lastTokenCount = 0
    state.contextAwareness.lastTokenCountProvenance = "measured"
    state.accumulationAnchor = 0
    state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
        config.contextAwareness,
        state.agentName,
    )
    const raw: any[] = [user("u_first", state.sessionId)]
    const stores: NoticeStoreInput[] = []
    const events: string[] = []
    const sessionLogger: any = {
        ...logger,
        info(message: string) {
            events.push(message)
        },
    }
    let serial = 0
    let fetchPause: (() => Promise<void>) | null = null
    const client: any = {
        session: {
            get: async () => ({ data: { id: state.sessionId } }),
            messages: async () => {
                if (fetchPause) await fetchPause()
                return { data: raw }
            },
            prompt: async () => ({}),
        },
        tui: { showToast: async () => {} },
    }
    const handler = createChatMessageTransformHandler(
        client,
        new Map([[state.sessionId, state]]),
        sessionLogger,
        config,
    )
    const toolContext: any = {
        config,
        logger: sessionLogger,
        client,
        workingDirectory: "",
        getState: () => state,
    }
    const execute = () =>
        createExecuteTool(toolContext).execute({}, { sessionID: state.sessionId } as any)
    async function prepare() {
        const id = `r_${label}_${++serial}`
        const loaded = structuredClone(raw)
        const current = response(id, state.sessionId!)
        raw.push(current)
        recordAliasProvenance(state, loaded)
        const before = stores.length
        const declared = new Set<string>()
        await handler(
            {
                sessionID: state.sessionId,
                responseID: id,
                model,
                notices: {
                    requestOnly: delivery,
                    store: async (input: NoticeStoreInput) => {
                        const existing = raw.some(
                            (m) =>
                                m.info.notice?.producer === input.producer &&
                                m.info.notice?.key === input.key,
                        )
                        if (existing) return "existing" as const
                        stores.push({ ...input })
                        raw.push({
                            info: {
                                ...user(`n_${id}`, state.sessionId!).info,
                                notice: {
                                    producer: input.producer,
                                    key: input.key,
                                    kind: input.kind ?? "event",
                                },
                            },
                            parts: [
                                {
                                    id: `np_${id}`,
                                    type: "text",
                                    synthetic: true,
                                    text: `<notice producer="${input.producer}">\n${input.text}\n</notice>`,
                                },
                            ],
                        })
                        return "stored" as const
                    },
                },
                presentation: { declare: (ids: string[]) => ids.forEach((v) => declared.add(v)) },
                purpose: "prompt",
            },
            { messages: loaded },
        )
        if (delivery === "refuse") {
            assert.ok(
                !loaded.some((m) => String(m.info.id).startsWith("icm-u")),
                "refuse path never appends a request-only carrier",
            )
        }
        assert.ok(stores.length - before <= 1, "one notice per preparation")
        return {
            id,
            messages: loaded,
            notices: stores.slice(before),
            complete(count: number, finish = "tool-calls") {
                Object.assign(current, response(id, state.sessionId!, count))
                current.info.finish = finish
                current.info.time.completed = 3
                recordAliasProvenance(state, [current])
            },
        }
    }
    return {
        config,
        state,
        raw,
        stores,
        events,
        client,
        toolContext,
        prepare,
        execute,
        pauseFetch(pause: (() => Promise<void>) | null) {
            fetchPause = pause
        },
    }
}

beforeEach(() => __setPhysicalWriteForTests(async () => {}))
afterEach(() => __setPhysicalWriteForTests(null))

describe("CP065 §12.1 ICM cadence gaps", () => {
    it("C1: first-sight new-user boundary preserves a stored checkpoint, while request-only presentation closes there", async () => {
        for (const delivery of ["refuse", "allow"] as const) {
            const h = harness(`c1_${delivery}`, 2_000, delivery)
            const initial = await h.prepare()
            initial.complete(1_000)
            const warm = await h.prepare()
            assert.equal(
                h.state.assessmentCheckpointActive,
                false,
                "warm reading is below the interval",
            )
            assert.equal(
                h.state.contextAwareness.lastTokenCount,
                1_000,
                "real handler accepted the provider reading",
            )
            warm.complete(5_000)
            assert.equal(
                h.state.lastUserMessageId,
                "u_first",
                "not a first-observation status flag",
            )
            const writing = await h.prepare()
            assert.equal(
                h.state.isNewTurnThisStep,
                false,
                "N fires mid-turn at the retained trigger",
            )
            assert.equal(h.state.contextAwareness.lastTokenCount, 5_000)
            assert.equal(h.state.checkpointEpoch, 1, "real positive growth fired the checkpoint")
            assert.equal(
                h.state.assessmentCheckpointActive,
                true,
                "N creates the checkpoint through the real handler",
            )
            assert.equal(h.state.resolvedMode, delivery === "refuse" ? "compact" : "optimize")
            assert.equal(
                h.state.assessmentStepCounter,
                1,
                "N reserves the directive's first counter",
            )
            let storedKey: string | undefined
            if (delivery === "refuse") {
                assert.equal(
                    writing.notices.filter((n) => n.text.includes("ASSESSMENT CHECKPOINT.")).length,
                    1,
                )
                storedKey = writing.notices[0].key
                assert.ok(
                    !writing.messages.some((m) => m.info.notice?.key === storedKey),
                    "N cannot contain the notice it stores",
                )
                assert.equal(h.state.noticeDelivery.checkpoint!.firstResponseID, null)
            } else {
                assert.equal(writing.notices.length, 0, "allow stores no ICM notice")
                assert.ok(
                    writing.messages.some((m) =>
                        m.parts.some((p: any) => p.text?.includes("ASSESSMENT CHECKPOINT.")),
                    ),
                    "under allow the request-only checkpoint is presented at N",
                )
            }
            writing.complete(5_000, "stop")
            h.config.contextAwareness.assessmentStepLimit = 2
            h.raw.push(user("u_new", h.state.sessionId!))
            const presenting = await h.prepare()
            assert.equal(
                h.state.isNewTurnThisStep,
                true,
                "N+1 is the actual next user turn's first preparation",
            )
            assert.equal(h.state.lastUserMessageId, "u_new")
            if (delivery === "refuse") {
                assert.equal(
                    h.state.assessmentCheckpointActive,
                    true,
                    "first sight cannot close on its new-user boundary or unseen response N",
                )
                assert.equal(h.state.assessmentStepCounter, 1, "unseen response adds no step")
                assert.equal(h.state.noticeDelivery.checkpoint!.firstResponseID, presenting.id)
                assert.ok(presenting.messages.some((m) => m.info.notice?.key === storedKey))
                assert.ok(!h.events.some((event) => event.startsWith("Assessment closed")))
            } else {
                assert.equal(
                    h.state.assessmentCheckpointActive,
                    false,
                    "allow presented at N, so N+1's boundary closes it as today",
                )
                assert.equal(
                    h.events.filter((event) => event === "Assessment closed — turn boundary")
                        .length,
                    1,
                )
            }
            presenting.complete(5_000, "stop")
            const following = await h.prepare()
            assert.equal(
                h.state.assessmentCheckpointActive,
                false,
                "at N+2 the presenting response is eligible evidence",
            )
            if (delivery === "refuse") {
                assert.equal(
                    following.notices.filter((n) => n.text.includes("ASSESSMENT CHECKPOINT CLOSED"))
                        .length,
                    1,
                )
                assert.equal(
                    h.events.filter((event) => event === "Assessment closed — step limit").length,
                    1,
                )
            } else {
                assert.equal(
                    h.events.filter((event) => event.startsWith("Assessment closed")).length,
                    1,
                    "the request-only close is not repeated at N+2",
                )
            }
        }
    })

    it("K2: absent compactThreshold inherits the configured percentage, not a fixed default, at adjacent rounded-token entry boundaries with U=968000", () => {
        for (const [percent, count, expected] of [
            [90, 866_359, false],
            [90, 866_360, true],
            [91, 876_039, false],
            [91, 876_040, true],
        ] as const) {
            const h = harness(`k2_${count}`)
            h.config.contextAwareness.thresholds.managementPhase = percent
            h.state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
                h.config.contextAwareness,
                h.state.agentName!,
            )
            assert.equal(h.config.contextAwareness.compactThreshold, undefined)
            assert.equal(h.state.enrolledContextAwareness!.compactThreshold, undefined)
            assert.equal(h.state.enrolledContextAwareness!.inheritedCompactThreshold, undefined)
            assert.equal(h.state.enrolledContextAwareness!.thresholds.managementPhase, percent)
            assert.equal(h.state.modelContextLimit, 1_000_000)
            assert.equal(h.state.contextAwareness.usableCapacity, 968_000)
            const reading = response(`reading_${count}`, h.state.sessionId!, count)
            recordAliasProvenance(h.state, [reading])
            updateContextUsage(h.state, h.config, logger, [reading], new Set(), false)
            assert.equal(h.state.contextAwareness.lastTokenCount, count, "qualified count premise")
            assert.equal(h.state.contextAwareness.managementPhaseActive, expected)
            assert.equal(h.state.phaseReason, expected ? "capacity-threshold" : null)
            assert.equal(h.state.managementEntryTokenCount, expected ? count : 0)
        }
    })

    it("C5: a threshold observed during a prune await is published on the actual staging step; stable staging writes nothing", async () => {
        for (const crossing of [true, false]) {
            const h = harness(`c5_threshold_${crossing}`)
            const stageResponse = await openBelowCapacity(h)
            // The provider reading belongs to THIS staging response. Complete before adding
            // its real prune part because complete() replaces parts; no later non-staging
            // assistant may mask lastStepHadManagementTool at the publication preparation.
            stageResponse.complete(crossing ? 650_000 : 500_000)
            const stage = await beginPruneAwait(h, stageResponse.id)
            if (crossing) {
                // Drive the requested ICM-level accounting/tool interleave. This is not a
                // claim that OpenCode itself runs a transform while a tool is executing.
                updateContextUsage(h.state, h.config, logger, h.raw, new Set(), false)
                assert.equal(h.state.contextAwareness.lastTokenCount, 650_000)
            } else {
                assert.equal(h.state.contextAwareness.lastTokenCount, 500_000)
            }
            const usagePct = h.state.contextAwareness.lastUsagePct
            assert.ok(usagePct !== null, "the crossing has a qualified percentage")
            assert.equal(
                usagePct >= 60,
                crossing,
                "advisory crossing versus stable value while fetch is pending",
            )
            assert.equal(h.state.stagedOps.length, 0, "transition occurred before stage commit")
            stage.release()
            const result = await stage.pending
            assert.match(result, /^Queued prune/)
            assert.equal(h.state.stagedOps.length, 1, "positive control really stages")
            stage.toolPart.state = {
                status: "completed",
                input: { ids: [stage.ref] },
                output: result,
                time: { start: 4, end: 5 },
            }
            h.pauseFetch(null)
            const publication = await h.prepare()
            assert.equal(
                h.state.lastStepHadManagementTool,
                true,
                "both crossing and stable preparations observe the actual staging step",
            )
            assert.equal(publication.notices.length, crossing ? 1 : 0)
            const text = publication.notices.map((n) => n.text).join("\n")
            assert.equal(
                (text.match(/\[context:/g) ?? []).length,
                crossing ? 1 : 0,
                "only the threshold event earns a figure",
            )
            assert.ok(!text.includes("<context-topology>"), "staging never earns a map")
            assert.ok(!text.includes("ASSESSMENT CHECKPOINT"))
            publication.complete(crossing ? 650_000 : 500_000)
            const unchanged = await h.prepare()
            assert.equal(unchanged.notices.length, 0, "unchanged threshold is not republished")
        }
    })

    it("C5: empty compact execute closes during a real prune await and publishes WORK once, without a staging figure or map", async () => {
        const h = harness("c5_phase")
        const stageResponse = await openBelowCapacity(h)
        const stage = await beginPruneAwait(h, stageResponse.id)
        assert.equal(await h.execute(), "Queue is empty — management phase closed.")
        assert.equal(h.state.contextAwareness.managementPhaseActive, false)
        let stageError = ""
        const rejected = assert.rejects(stage.pending, (error: Error) => {
            assert.ok(error instanceof Error, "the in-flight stage is rejected after the close")
            assert.match(error.message, /no matching tool output|respect phase boundaries/)
            stageError = error.message
            return true
        })
        stage.release()
        await rejected
        stage.toolPart.state = {
            status: "error",
            input: { ids: [stage.ref] },
            error: stageError,
            time: { start: 4, end: 5 },
        }
        h.pauseFetch(null)
        assert.equal(h.state.stagedOps.length, 0)
        const publication = await h.prepare()
        assert.equal(publication.notices.length, 1)
        assert.equal((publication.notices[0].text.match(/ICM · WORK PHASE/g) ?? []).length, 1)
        assert.ok(!publication.notices[0].text.includes("ICM · MANAGEMENT PHASE"))
        assert.ok(
            !publication.notices[0].text.includes("[context:"),
            "phase-only change, not a staging figure",
        )
        assert.ok(!publication.notices[0].text.includes("<context-topology>"))
        publication.complete(500_000)
        assert.equal((await h.prepare()).notices.length, 0, "stable WORK phase is silent")
    })

    it("OV1: real overflow captures an open-phase directive, then empty execute closes before first delivery; delivered claims stay as-of", async () => {
        for (const closes of [true, false]) {
            const h = harness(`ov1_${closes}`)
            const stageResponse = await openBelowCapacity(h)
            const stage = await beginPruneAwait(h, stageResponse.id)
            stage.release()
            const staged = await stage.pending
            stage.toolPart.state = {
                status: "completed",
                input: { ids: [stage.ref] },
                output: staged,
                time: { start: 4, end: 5 },
            }
            h.pauseFetch(null)
            assert.equal(h.state.stagedOps.length, 1)
            const tail = response(`large_${h.state.sessionId}`, h.state.sessionId!)
            const largeCall = `toolu_01TAIL${h.state.sessionId!.replace(/[^A-Za-z0-9]/g, "")}`
            tail.parts = [
                { id: `large_step_${h.state.sessionId}`, type: "step-start" },
                {
                    id: `large_part_${h.state.sessionId}`,
                    type: "tool",
                    tool: "read",
                    callID: largeCall,
                    state: {
                        status: "completed",
                        input: { filePath: "public-large-fixture.md" },
                        output: "one two three four five six seven eight nine ten\n".repeat(20_000),
                        time: { start: 4, end: 5 },
                    },
                },
            ]
            h.raw.push(tail)
            h.config.contextAwareness.overflowProtection.enabled = true
            const captured = await h.prepare()
            assert.equal(captured.notices.length, 1)
            assert.match(
                captured.notices[0].text,
                /OVERFLOW-THRESHOLD\./,
                "the real flow captured overflow",
            )
            assert.equal(
                h.state.overflowWithheldCallIds.has(largeCall),
                true,
                "actual withholding, not a builder-only fixture",
            )
            assert.equal(
                h.state.stagedOps.length,
                0,
                "overflow really applied the queued prune first",
            )
            assert.equal(
                h.state.contextAwareness.managementPhaseActive,
                true,
                "capture predates close",
            )
            assert.ok(
                h.state.contextAwareness.lastTokenCount! < 866_360,
                "recovery permits an empty compact close",
            )
            assert.ok(
                !captured.messages.some((m) => m.info.notice?.key === captured.notices[0].key),
                "captured notice is not delivered in its writing request",
            )
            if (closes) assert.equal(await h.execute(), "Queue is empty — management phase closed.")
            assert.equal(h.state.contextAwareness.managementPhaseActive, !closes)
            captured.complete(500_000)
            const firstDelivery = await h.prepare()
            const delivered = firstDelivery.messages.find(
                (m) => m.info.notice?.key === captured.notices[0].key,
            )
            assert.ok(delivered, "the next preparation actually loads the complete stored notice")
            const text = delivered.parts.map((p: any) => p.text ?? "").join("\n")
            assert.ok(
                text.includes(captured.notices[0].text),
                "delivered text is the captured event, not rebuilt from current state",
            )
            assert.match(text, /was applied first, leaving nothing staged\./)
            assert.ok(!text.includes("nothing remains staged"), "no current queue claim")
            assert.ok(
                !text.includes("Management tools are licensed;"),
                "no current licensing claim",
            )
            assert.match(text, /When ICM wrote this, management tools were licensed;/)
            assert.match(text, /placed the request it was then preparing/, "headroom is as-of too")
            const liveCheck = text.indexOf(
                "All of this is as of that request; base what you do next on your current phase and headroom, which `icm-cmd context-status` reports.",
            )
            const choices = text.indexOf("What to do with the withheld output(s) is your call:")
            assert.ok(liveCheck >= 0 && choices > liveCheck, "live check precedes action choices")
            assert.equal(
                h.state.contextAwareness.managementPhaseActive,
                !closes,
                "negative control remains live; positive delivery does not reopen",
            )
        }
    })
})
