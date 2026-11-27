import assert from "node:assert/strict"
import { test } from "node:test"
import type { LLMRequest, Message } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { eligibleFloorTail } from "./host-v2-c0-sessions"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { createSessionState } from "../lib/state/state"
import { beginNoticePreparation } from "../lib/state/notice-delivery"
import { stageOperation } from "../lib/state/staged-queue"
import { applyEnrollmentContextAwarenessPolicy } from "../lib/enrollment"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createIcmV2RequestDriver, type IcmV2ContextEvent } from "../lib/host/v2/request-driver"
import { createIcmV2DriverServices } from "../lib/host/v2/driver-services"
import { createAppliedCallReconciler } from "../lib/host/v2/applied-calls"
import { createPolicyEventWriter } from "../lib/host/v2/policy-event"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { authoredAt } from "../lib/host/v2/records/read"
import type { IcmV2OwnerSession } from "../lib/host/v2/owner"
import type { ContextDomain, OwnerHooks, PreRenderFacts } from "../lib/host/v2/owner-contract"
import { setHostToolBinding, V2_HOST_BINDING } from "../lib/host/tool-binding"
import { preparationNoticeKey } from "../lib/request-context"
import { buildOverflowDirectiveText, buildOverflowReplacementNotice } from "../lib/messages/overflow-protection"
import { createS14Fixture } from "./instruments/icm3-s14-fixture"

const id = (name: string) => `msg_post_${name}` as NonNullable<IcmV2ContextEvent["assistantMessageID"]>
const tool = (call: string, body: string, name = "read", input: object = {}) => ({ type: "tool", id: call, name,
    state: { status: "completed", input, content: [{ type: "text", text: body }] }, time: { created: 100, completed: 101 } })
const raw = (seq: number, name: string, content: unknown[], extra: object = {}) => ({ seq, message: decodeRow({
    id: id(name), type: "assistant", agent: "build", model: facts().model, content,
    time: { created: seq * 100, completed: seq * 100 + 1 }, ...extra,
}) })
type FloorInput = Parameters<OwnerHooks["floor"]>[0]
type Prepared = Parameters<OwnerHooks["prepared"]>[0]

/** Real C0 transactions + M2a accounting/floor + the composed policy/render service.
 * This is not the native runner: it explicitly drives Core's admitted floor and the
 * same-row preRender/context/project loop. No fabricated figure or acceptance proof. */
async function harness(options: {
    delivery?: "allow" | "refuse"
    inputLimit?: number
    reject?: "both" | "commit"
    suffixWrite?: "throw" | "refuse"
    body?: string
    spare?: string
    readingContent?: unknown[]
    readingTokens?: NonNullable<PreRenderFacts["reading"]>["tokens"]
    optimizeInterval?: number
    operationalRoom?: number
    loadedProject?: boolean
} = {}) {
    const config = deepCloneConfig(defaultConfig)
    config.snapshots = "off"
    config.compactionAuto = false
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.modelModes = {}
    config.contextAwareness.accumulationInterval.optimize = options.optimizeInterval ?? 1_000_000
    if (options.operationalRoom !== undefined)
        config.contextAwareness.overflowProtection.operationalRoom = options.operationalRoom
    config.contextAwareness.thresholds = { advisory: 0, managementPhase: 90, critical: 0 }
    const body = options.body ?? "source material ".repeat(500), spare = options.spare ?? "recoverable spare ".repeat(700)
    const core = createFake([raw(1, "body", [tool("call_body", body)]), raw(2, "spare", [tool("call_spare", spare)]),
        raw(3, "stage", [tool("call_stage", "queued", "extract-distill", { targets: [{ id: "old", distillation: "staging text ".repeat(400) }] })])],
        { sessionID: SESSION, budgets: { floor: 2000, preRender: 2000, project: 2000, prepared: 2000 } })
    const entry = createIcmV2SessionState() as IcmV2OwnerSession
    entry.policy = createSessionState()
    const state = entry.policy
    state.sessionId = SESSION
    state.agentName = "build"
    const delivery = options.delivery ?? "refuse"
    const f: PreRenderFacts = { ...facts(), notices: { requestOnly: delivery, source: "user" },
        capacity: { ...facts().capacity, context: 1_000_000, input: options.inputLimit ?? 12000,
            ceiling: options.inputLimit ?? 12000, auto: false } }
    applyEnrollmentContextAwarenessPolicy(state, config.contextAwareness, {
        sessionID: SESSION, isSubAgent: false, agentName: f.agent, modelId: f.model.id, variant: undefined,
    })
    const logs: { message: string; data: any }[] = [], logger: any = {
        forSession: () => logger,
        ...Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level,
            (message: string, data: any) => logs.push({ message, data })])), savePreparedRequest: async () => {},
    }
    let proofReads = 0, bodyViews = 0, ordinary = 0, postFloor = 0, previous: string | undefined, seq = 0
    let viewCalls = 0, bodyCalls = 0, withholdingPulls = 0
    const context: ContextDomain = { ...core.domain, view: async (session, viewOptions) => {
        viewCalls++
        if (!viewOptions.presented && viewOptions.bodies) bodyViews++
        if (!viewOptions.presented && viewOptions.since !== undefined) proofReads++
        return core.domain.view(session, viewOptions)
    }, bodies: (...args) => { bodyCalls++; return core.domain.bodies(...args) } }
    let applied!: ReturnType<typeof createAppliedCallReconciler>
    const ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    const services = createIcmV2DriverServices({ context, getSlot: () => entry, config, logger, ordinaryCounters,
        changes: createS14Fixture(() => core.drive.snapshot().rows, () => { withholdingPulls++ }),
        applied: (session, plan, revision) => { if (plan && revision !== undefined) applied?.applied(session, plan, revision) }, queueDropped: () => {} })
    const tracked: Promise<unknown>[] = []
    applied = createAppliedCallReconciler({ core: context, config, select: services.select,
        restored: services.restored, track: (job) => { tracked.push(job) }, log: (message, data) => logger.debug(message, data),
        warn: (_session, message, data) => logger.warn(message, data) })
    const notices = new Map<string, { id: string; text: string; row: string; promoted: boolean }>()
    const writes: { key: string; text: string; responseID: string | undefined }[] = []
    const poison = (batch: NonNullable<Awaited<ReturnType<OwnerHooks["floor"]>>["commit"]>) => ({ ...batch,
        records: [...batch.records, { id: `bad_${batch.records[0]?.id}`, kind: "replace" as const,
            field: "tool.output" as const, target: { messageID: id("absent"), callID: "absent" }, value: "bad" }] })
    const authority = { getSlot: () => entry, active: () => true }
    const driver = createIcmV2RequestDriver({ config, logger, getSlot: () => entry, active: authority.active,
        accounting: { ...services.accounting, floor: async (input) => {
            const result = await services.floor.floor(input)
            return { ...result, ...(result.commit && options.reject ? { commit: poison(result.commit) } : {}),
                ...(result.fallback && options.reject === "both" ? { fallback: poison(result.fallback) } : {}) }
        } },
        floorFacts: services.floorFacts,
        appliedCalls: applied,
        reconcile: async (event, current, owned) => {
            ordinary++
            beginNoticePreparation(state, [], false)
            return services.reconcile(event, current, owned, { isNewTurn: false })
        },
        reconcileAfterFloor: async (...args) => { postFloor++; return services.renderAfterFloor(...args) },
        synthetic: async (input) => {
            const key = input.metadata.stored_notice.key
            writes.push({ key, text: input.text, responseID: state.requestContext.responseID })
            if (key.endsWith(":floor")) {
                if (options.suffixWrite === "throw") throw new Error("injected suffix write failure")
                if (options.suffixWrite === "refuse") return { id: "" }
            }
            if (!notices.has(key)) notices.set(key, { id: `msg_post_notice_${notices.size}`, text: input.text,
                row: state.requestContext.responseID!, promoted: false })
            return { ...notices.get(key)!, kind: "waiting" as const }
        },
        warn: async () => {}, persist: createPolicyEventWriter(context, logger, authority),
    })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, hooks: { ...driver.hooks, lifecycle: async () => {} } })
    assert.equal(await core.drive.enroll(f), true)
    const initial = await core.domain.view(SESSION, { presented: false })
    entry.latestViewRevision = initial.revision
    await core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
        revision: initial.revision, boundary: f.model, request: { system: [], messages: [], tools: [] } as any })
    const tokens = options.readingTokens ?? { input: 9999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
    core.drive.append(raw(core.drive.snapshot().clock + 1, "reading", options.readingContent ?? [{ type: "text", text: "answer" }], { tokens }))
    core.drive.reading({ assistantMessageID: id("reading"), tokens })
    const reading = (await core.domain.readings(SESSION, {})).find((value) => value.assistantMessageID === id("reading"))!
    core.drive.append(raw(core.drive.snapshot().clock + 1, "seed", [], { time: { created: 500 } }))
    seq = core.drive.snapshot().clock
    const shown = async () => {
        const rows = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: f.model })
        const messages: Message[] = [], sources = new Map<Message, { row: any; item?: number }>()
        for (const row of rows) {
            if (row.type === "assistant") {
                const content: any[] = [], results: { item: number; part: any }[] = []
                for (const [item, part] of row.content.entries()) {
                    if (part.type === "tool") {
                        content.push({ type: "tool-call", id: part.id, name: part.name, input: part.state.input })
                        results.push({ item, part: { type: "tool-result", id: part.id, name: part.name,
                            result: { type: "content", value: "content" in part.state ? part.state.content : [] } } })
                    } else if (part.type === "text") content.push({ type: "text", text: part.text })
                }
                if (!content.length) continue
                const m: Message = { role: "assistant", id: row.id, content }; messages.push(m); sources.set(m, { row: row.id })
                for (const result of results) {
                    const m: Message = { role: "tool", content: [result.part] }; messages.push(m); sources.set(m, { row: row.id, item: result.item })
                }
            } else if ("text" in row && typeof row.text === "string") {
                const m: Message = { role: "user", id: row.id, content: [{ type: "text", text: row.text }] }
                messages.push(m); sources.set(m, { row: row.id })
            }
        }
        return { messages, sources }
    }
    const prepare = async (name = "next", attempt = 0, contextRevision?: number) => {
        if (previous !== name) {
            seq = core.drive.snapshot().clock
            for (const [key, notice] of notices) if (!notice.promoted) {
                notice.promoted = true
                core.drive.append({ seq: ++seq, message: decodeRow({ id: notice.id, type: "synthetic", text: notice.text,
                    metadata: { stored_notice: { producer: "icm", key, kind: "event" } }, time: { created: seq * 100 } }) })
            }
            if (name !== "seed") core.drive.append(raw(++seq, name, [], { time: { created: seq * 100 } }))
            previous = name
        }
        const current = { ...f, reading, revision: (await core.domain.view(SESSION, { presented: false })).revision }
        driver.observeFacts(current)
        await services.prepareRestoreSelection(current)
        await driver.hooks.preRender(current)
        const { messages, sources } = await shown()
        const ownSystem = { type: "text" as const, text: "Core instructions", metadata: { experimental: { instructions: [{ key: "core", text: "Core instructions" }] } } }
        const event: IcmV2ContextEvent = { sessionID: SESSION, assistantMessageID: id(name), agent: f.agent, model: f.model,
            notices: f.notices, tools: Object.fromEntries(["prune", "extract-distill", "compress", "execute-management"].map((name) => [name,
                { description: "fixture offer", input: { type: "object" as const } }])), messages, system: [ownSystem], tail: [] }
        const identities = [...messages]
        if (contextRevision !== undefined) driver.observeFacts({ ...current, revision: contextRevision })
        await driver.context(event)
        assert.deepEqual(event.messages, identities)
        event.messages.forEach((message, index) => assert.equal(message, identities[index]))
        assert.equal(event.system[0], ownSystem)
        assert.equal(ownSystem.text, ownSystem.metadata.experimental.instructions[0].text)
        const request = { messages: [...event.messages, ...event.tail!], system: event.system, tools: [] } as unknown as LLMRequest
        const projectInput = { ...current, assistantMessageID: id(name), attempt, request, sources }
        // aaeb's fake drive.project substitutes its CURRENT head. Native1239 instead
        // forwards this load's revision; preserve it for the fresh C9/CAS witness.
        const projection = await (options.loadedProject ? driver.hooks.project(projectInput) : core.drive.project(projectInput))
        assert.ok(projection, "the actual Core project admits this response's floor authority")
        const prepared = { sessionID: SESSION, assistantMessageID: id(name), attempt, revision: current.revision,
            boundary: f.model, population: { boundary: 0, skipped: [] }, intervals: [{ lo: 1, hi: seq }], request } as Prepared
        return { event, projection, prepared, current }
    }
    const stage = async () => {
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        const view = await readPolicyView(context, SESSION, entry, config, logger), counter = activeOrdinaryCounter(state)
        const op = stageOperation(state, { tool: "extract-distill", callID: "call_body", replacementText: "short",
            originalTokens: counter.count(body), replacementTokens: counter.count("short"), plannedDelta: counter.count(body) - counter.count("short"),
            origins: new Map(), authoredKey: authoredAt(view.basis.mapped, 3, "call_stage") }).operation
        entry.queueBasis = view.basis
        return op
    }
    const floor = async (step: Awaited<ReturnType<typeof prepare>>, mode: "prepare" | "late" = "prepare") => {
        // A shared-clock predecessor may be a K8 event, not a stored row. Bind
        // Core to the actual preceding input row, never the numeric clock minus one.
        // Q-AT: Core's eligible tail skips user-only notes and unfinished assistants.
        const tailSeq = eligibleFloorTail(core.drive.snapshot().rows, step.prepared.assistantMessageID)
        const input: FloorInput = { sessionID: SESSION, revision: step.current.revision,
            projected: step.projection.figure, tailSeq,
            ...(mode === "late" ? { mode, target: step.projection.figure, rejected: { message: "fixture provider rejection" } } : { mode }) }
        return core.drive.floor(input)
    }
    // Establish the real kernel/currency on an earlier row, as a staged queue's producer would
    // have done. Tests below never insert a staging action into a still-preparing first row.
    const firstPreparation = await prepare("seed")
    ordinary = postFloor = proofReads = bodyViews = 0
    return { core, context, driver, services, entry, state, config, logs, notices, writes, initial: firstPreparation, prepare, stage, floor,
        window: (limit: number) => { Object.assign(f.capacity, { input: limit, ceiling: limit }) },
        pulls: () => withholdingPulls,
        io: () => ({ viewCalls, bodyCalls }),
        counts: () => ({ ordinary, postFloor, proofReads, bodyViews }), drain: () => Promise.all(tracked) }
}

const text = (event: IcmV2ContextEvent) => event.tail!.map((m) => m.content.flatMap((p) => p.type === "text" ? [p.text] : []).join("\n")).join("\n")

for (const limit of [4, 1000] as const)
test(`M2fix A6 fresh C9 then floor: native-read limit ${limit} LINES preserves QAB and uses the accepted next CAS base`, async () => {
    // floorPair's limit is read LINES, not maxWithheldOutputs. This is an in-process
    // read-shaped C0 fixture, not a Native tool/runner or the retained A6 venue.
    const lines = Array.from({ length: 800 }, (_, index) => `FLOOR_RAW_${String(index).padStart(4, "0")} ${"evidence ".repeat(14)}`)
    const output = lines.slice(0, limit).join("\n").slice(0, 51200)
    const reading = { ...tool("call_a6_fresh_read", output, "read", { path: "floor.txt", limit }),
        time: { created: 500, completed: 501 } }
    const h = await harness({ delivery: "allow", inputLimit: 60000, body: "", spare: "",
        optimizeInterval: 0, operationalRoom: 8000, loadedProject: true, readingContent: [reading],
        readingTokens: { input: 20000, output: 16, reasoning: 0, cache: { read: 0, write: 0 } } })
    const first = h.initial, loaded = first.current.revision
    const own = h.logs.filter((line) => line.message === "Commit accepted" && line.data.records === 0).at(-1)
    assert.ok(own && own.data.revision > loaded, "an actual first-row C9 write, not a manual watermark or a warmed retry")
    const accepted = own.data.revision as number
    assert.ok(accepted - loaded > 1, "Core's durable-event sequence is not guessed as loaded+1")
    assert.equal(h.entry.latestViewRevision, accepted)
    assert.equal(first.prepared.revision, loaded, "the loaded prepared candidate is not moved by state-only C9")
    assert.equal(first.current.reading!.revision, loaded)
    assert.equal((await h.core.domain.readings(SESSION, {})).find((value) => value.assistantMessageID === id("reading"))!.revision, loaded)
    assert.equal(h.config.contextAwareness.overflowProtection.maxWithheldOutputs, 16)
    assert.equal(first.projection.overTrigger, limit === 1000)
    if (limit === 4) {
        assert.equal((await h.core.domain.view(SESSION, { presented: false })).records.length, 0)
        assert.ok(JSON.stringify(first.prepared.request.messages).includes("FLOOR_RAW_0000"))
    } else {
        const result = await h.floor(first)
        const offered = h.entry.floor!.offers.at(-1)!.batches[0].batch
        assert.equal(offered.base, accepted, "the existing accepted-state-only observer must connect C9 to the next CAS")
        assert.equal(result.floor.accepted, "commit", JSON.stringify(result))
        const view = await h.core.domain.view(SESSION, { presented: false, bodies: true })
        assert.ok(view.records.some((record) => !record.retired && record.record?.kind === "replace" &&
            record.record.field === "tool.output" && record.record.target.callID === "call_a6_fresh_read" && record.record.recoverable))
        const shown = await h.core.domain.bodies(SESSION, undefined, { presented: true, boundary: first.current.model })
        assert.equal(JSON.stringify(shown).includes("FLOOR_RAW_0000"), false)
        const raw = await h.core.domain.bodies(SESSION, [id("reading")], { presented: false })
        assert.ok(JSON.stringify(raw).includes("FLOOR_RAW_0000"))
        assert.equal(first.prepared.revision, loaded)
        assert.equal(first.current.reading!.revision, loaded)
    }
    await h.drain()
})

/** Consumer contract twins, not worker rewrites: change only author kind OR born
 * IDs. All other acceptance operands must independently match the actual offer. */
async function foreignAcceptance(h: Awaited<ReturnType<typeof harness>>,
    first: Awaited<ReturnType<Awaited<ReturnType<typeof harness>>["prepare"]>>, foreign: "author" | "ids") {
    // Direct Core commits bind the preceding settled stored row, not either
    // preparing placeholder and not a shared-clock event minus one.
    const tail = h.core.drive.snapshot().rows.findLast((row) => row.message.id !== first.prepared.assistantMessageID &&
        (row.message.type !== "assistant" || row.message.time.completed !== undefined))!
    const offered = await h.driver.hooks.floor({ mode: "prepare", sessionID: SESSION,
        revision: first.current.revision, tailSeq: tail.seq, projected: first.projection.figure })
    assert.ok(offered.commit)
    const offer = h.entry.floor!.offers.at(-1)!, batch = offer.batches[0]
    assert.equal(offer.tail, tail.seq)
    assert.deepEqual(batch.batch, offered.commit)
    const input = { ...offered.commit, author: { kind: foreign === "author" ? "operator" as const : "preparation" as const },
        ...(foreign === "ids" ? { records: offered.commit.records.map((record) => ({ ...record, id: `foreign_${record.id}` })) } : {}) }
    const accepted = await h.core.domain.commit(SESSION, input)
    assert.ok(accepted.ok, JSON.stringify(accepted))
    if (!accepted.ok) throw new Error("foreign acceptance prerequisite refused")
    const actual = await h.core.domain.view(SESSION, { presented: false, bodies: true })
    const candidate = actual.commits.find((commit) => commit.revision === accepted.revision)!
    assert.ok(candidate)
    assert.equal(candidate.authorSeq, offer.tail, "only the intended author-kind/ID term may reject this candidate")
    assert.equal(candidate.authorKind, input.author.kind)
    assert.equal(candidate.deltaStale, false)
    assert.deepEqual(candidate.delta, offered.commit.delta, "complete delta, not merely an equal amount")
    const born = actual.records.filter((record) => record.createdSeq === accepted.revision)
    assert.equal(born.length, offered.commit.records.length)
    assert.deepEqual(new Set(born.map((record) => record.id)), new Set(input.records.map((record) => record.id)))
    for (const record of batch.freshRetire) {
        assert.deepEqual(actual.records.find((entry) => entry.id === record)?.retired,
            { reason: "owner", rev: accepted.revision })
    }
    assert.equal(actual.records.some((record) => record.retired?.reason === "owner" &&
        record.retired.rev === accepted.revision && !offered.commit!.retire?.includes(record.id)), false)
    return offered
}
test("post-floor internal key: unchanged v1 grammar, no host-input override or fabricated response identity", () => {
    assert.equal(preparationNoticeKey({ responseID: "actual" }), "prep:actual")
    assert.equal(preparationNoticeKey({ responseID: "actual", noticeKey: "prep:actual:floor" }), "prep:actual:floor")
    assert.equal(preparationNoticeKey({ noticeKey: "prep:invented:floor" }), null)
    // No host-input override: v1's transform-input parser (removed from the 3.x line) never read
    // `noticeKey`. v2 has no parser: its request driver writes the request context field by field
    // from the event and sets `noticeKey: undefined` (host/v2/request-driver.ts), assigning the
    // key only around its own post-floor suffix; host-v2-a3-phaseb-floor checks the ordinary
    // `prep:<id>` key after a `:floor` suffix.
})
function fullCarrier(value: string, figure: RegExp | null = /ICM · \[context:/) {
    assert.match(value, /ICM · MANAGEMENT PHASE/)
    if (figure) assert.match(value, figure)
    else assert.doesNotMatch(value, /ICM · \[context/)
    assert.match(value, /<context-topology>/)
    assert.match(value, /OVERFLOW-THRESHOLD/)
    assert.match(value, /call_spare|call_body/)
    assert.doesNotMatch(value, /No text tool output was withheld/)
}

test("R90 live WH: accepted prepare-floor rerender polls once per preRender call with new facts on the same ID/attempt", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness({ body: "rerender source evidence ".repeat(3000) })
        assert.equal(h.pulls(), 0, "the no-WH seed preparation is a negative control for the same S14 observer")
        const spare = h.core.drive.snapshot().rows.find((row) => row.message.id === id("spare"))!.message as any
        assert.equal(spare.content[0].id, "call_spare")
        const counter = activeOrdinaryCounter(h.state), estimatedTokens = counter.count(spare.content[0].state.content[0].text)
        const before = await h.core.domain.view(SESSION, { presented: false })
        const held = await h.core.domain.commit(SESSION, { base: before.revision, author: { kind: "operator" }, records: [{
            id: "r90-held", kind: "replace", target: { messageID: id("spare"), callID: "call_spare" },
            field: "tool.output", recoverable: true,
            value: buildOverflowReplacementNotice("call_spare", { tool: "read", tier: "rerun-safe", estimatedTokens }),
            meta: { v: 2, kind: "withholding", tier: "rerun-safe", withheldTokens: estimatedTokens, counter: counter.profileId },
        }] })
        assert.ok(held.ok, JSON.stringify(held))
        const liveHeld = async () => (await h.core.domain.view(SESSION, { presented: false })).records.some((entry) =>
            entry.id === "r90-held" && !entry.retired && !entry.masked)
        const initialPulls = h.pulls(), first = await h.prepare()
        assert.equal(h.pulls() - initialPulls, 1, "the same-facts selection-to-warm handoff shares its ordinary poll")
        assert.ok(await liveHeld())
        assert.equal(first.projection.overTrigger, true, "the real kernel, not a supplied figure, triggers the floor")
        const firstFrame = h.services.accounting.getFrame(SESSION)!
        assert.equal(firstFrame.assistantMessageID, id("next"))
        assert.equal(firstFrame.attempt, 0)
        const outcome = await h.floor(first)
        assert.equal(outcome.floor.mode, "prepare")
        assert.equal(outcome.floor.accepted, "commit", JSON.stringify(h.logs))
        assert.equal(outcome.accepted, 1)
        assert.ok(outcome.results[0].ok)
        assert.ok(await liveHeld(), "the pre-existing live WH survives the genuine accepted floor")
        const accepted = await h.core.domain.view(SESSION, { presented: false })
        assert.ok(accepted.revision > first.current.revision)
        assert.ok(accepted.records.some((entry) => entry.id !== "r90-held" && !entry.retired && !entry.masked &&
            (entry.meta as any)?.kind === "withholding"), "the actual floor added another withholding record")
        assert.equal(h.pulls() - initialPulls, 1, "this ordinary-tool case has no raw-retirement fence or extra floor poll")
        const rerender = await h.prepare()
        assert.notEqual(rerender.current, first.current, "the accepted-floor reload supplies a genuinely new facts object")
        assert.equal(rerender.current.revision, accepted.revision)
        assert.equal(rerender.prepared.assistantMessageID, first.prepared.assistantMessageID)
        assert.equal(rerender.prepared.attempt, first.prepared.attempt)
        assert.equal(h.pulls() - initialPulls, 2, "the new preRender call earns its own single ordinary S14 pull")
        assert.ok(await liveHeld(), "the rerender did not retire WH just to obtain the no-WH path")
        const secondFrame = h.services.accounting.getFrame(SESSION)!
        assert.equal(secondFrame.assistantMessageID, firstFrame.assistantMessageID)
        assert.equal(secondFrame.attempt, firstFrame.attempt)
        assert.notEqual(secondFrame.request, firstFrame.request)
        const prepared = await h.core.drive.prepared({ sessionID: SESSION,
            assistantMessageID: rerender.prepared.assistantMessageID, attempt: rerender.prepared.attempt,
            revision: rerender.prepared.revision, boundary: rerender.prepared.boundary,
            request: rerender.prepared.request, floor: outcome.floor })
        assert.equal(prepared?.floor?.accepted, "commit")
        assert.deepEqual(h.core.drive.snapshot().bindings.find((binding) => binding.assistantMessageID === id("next")), {
            assistantMessageID: id("next"), revision: rerender.current.revision, attempt: 0,
        })
        await h.drain()
    } finally { restore() }
})

for (const delivery of ["allow", "refuse"] as const) test(`post-floor complete ${delivery} suffix: real accept, same row and retry`, async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness({ delivery }), first = await h.prepare(), op = await h.stage()
        const clock = h.state.stepsSinceManagement
        assert.equal(first.projection.overTrigger, true, "real M2a projection, not an invented trigger figure")
        const outcome = await h.floor(first)
        assert.equal(outcome.floor.accepted, "commit", JSON.stringify(h.logs))
        assert.equal(h.state.stagedOps[0], op, "Core acceptance alone has not yet been proved to ICM")
        const before = h.counts(), rerender = await h.prepare()
        assert.equal(h.state.stagedOps.length, 0, "the preRender proof clears before suffix composition")
        assert.equal(h.state.stepsSinceManagement, clock, "the same row does not spend another real phase step")
        assert.deepEqual({ ordinary: h.counts().ordinary, postFloor: h.counts().postFloor }, { ordinary: 1, postFloor: 1 })
        assert.equal(h.counts().proofReads - before.proofReads, 1, "reuse the floor's one metadata proof, no driver proof view")
        const receipts = h.services.floorFacts(SESSION)!.acceptedReceipts
        assert.equal(receipts.length, 1)
        assert.equal(receipts[0].mode, "prepare")
        assert.equal(receipts[0].assistantMessageID, id("next"))
        assert.equal(receipts[0].tier0Applied, true)
        if (delivery === "allow") {
            assert.deepEqual(rerender.event.tail!.slice(0, first.event.tail!.length), first.event.tail, "ordinary draft is immutable")
            fullCarrier(text({ ...rerender.event, tail: rerender.event.tail!.slice(first.event.tail!.length) }))
            assert.equal(h.writes.length, 0)
        } else {
            assert.deepEqual(rerender.event.tail, [])
            const suffix = h.notices.get(`prep:${id("next")}:floor`)!
            fullCarrier(suffix.text)
            assert.equal(h.state.noticeDelivery.successfulKeys.phase?.key, `prep:${id("next")}:floor`, "shown closures capture the suffix key too")
            assert.equal(h.state.noticeDelivery.successfulKeys.phase?.responseID, id("next"), "key is not a response identity")
            assert.equal(h.writes.find((write) => write.key.endsWith(":floor"))!.responseID, id("next"))
            assert.equal(h.state.noticeDelivery.management?.firstResponseID ?? null, null)
            assert.equal(rerender.prepared.request.messages.some((message) => message.id === suffix.id), false)
        }
        const after = h.counts(), retry = await h.prepare("next", 1)
        assert.equal(h.counts().postFloor, after.postFloor)
        assert.deepEqual(retry.event.tail, rerender.event.tail)
        assert.equal(h.counts().proofReads, after.proofReads, "an accepted receipt is not re-proved on retries")
        await h.driver.hooks.prepared({ ...retry.prepared, floor: outcome.floor })
        const next = await h.prepare("after")
        await h.driver.hooks.prepared(next.prepared)
        assert.equal(h.state.overflowEventThisStep, false, "floor event resets per new row")
        assert.equal(h.state.overflowQueueAppliedThisStep, undefined)
        assert.doesNotMatch(h.notices.get(`prep:${id("after")}`)?.text ?? text(next.event), /OVERFLOW-THRESHOLD/)
        await h.drain()
    } finally { restore() }
})

test("post-floor refusing opener: suffix key governs first sight, real later-row clock and the complete footer", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness()
        // A configured step hold is independent of overflow recoverability. It gives the
        // unchanged v1 footer a determinate verdict without fabricating an eligible population.
        h.config.contextAwareness.stepProtection = 100
        const first = await h.prepare()
        assert.equal(h.state.contextAwareness.managementPhaseActive, false)
        const outcome = await h.floor(first)
        assert.equal(outcome.floor.accepted, "commit")
        const same = await h.prepare()
        const key = `prep:${id("next")}:floor`, suffix = h.notices.get(key)!
        fullCarrier(suffix.text)
        assert.match(suffix.text, /No tool outputs or Task callback regions currently eligible for extract-distill or prune/)
        assert.equal(h.state.noticeDelivery.management?.key, key)
        assert.equal(h.state.noticeDelivery.management?.firstResponseID, null)
        assert.equal(h.state.noticeDelivery.successfulKeys.management?.responseID, id("next"))
        assert.equal(h.state.noticeDelivery.successfulKeys.footer?.key, key)
        await h.driver.hooks.prepared({ ...same.prepared, floor: outcome.floor })
        const retry = await h.prepare("next", 1)
        await h.driver.hooks.prepared(retry.prepared)
        assert.equal(h.state.noticeDelivery.management?.firstResponseID, null, "same-row retry never promotes the waiting opener")
        const clock = h.state.stepsSinceManagement
        const seen = await h.prepare("seen")
        assert.equal(h.state.stepsSinceManagement, clock, "pre-sight rows cannot spend the opener's phase clock")
        await h.driver.hooks.prepared(seen.prepared)
        assert.equal(h.state.noticeDelivery.management?.firstResponseID, id("seen"))
        await h.prepare("later")
        assert.equal(h.state.stepsSinceManagement, clock + 1, "v1's real later-row test, not a fabricated floor response ID")
        assert.equal(h.writes.filter((write) => write.key === key).length, 1)
        await h.drain()
    } finally { restore() }
})

test("post-floor reset completion is proved once and its event survives settlement", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness(), first = await h.prepare(); await h.stage()
        h.state.resetActive = true
        h.state.allPromoted = true
        const resets = h.state.resetCount
        assert.equal((await h.floor(first)).floor.accepted, "commit")
        await h.prepare()
        assert.equal(h.state.resetActive, false)
        assert.equal(h.state.resetCount, resets + 1)
        assert.equal(h.state.overflowQueueAppliedThisStep?.completedReset, true)
        assert.match(h.notices.get(`prep:${id("next")}:floor`)!.text, /staged reset queue applied and reset elevation closed/)
        await h.prepare("next", 1)
        assert.equal(h.state.resetCount, resets + 1)
        await h.drain()
    } finally { restore() }
})

for (const reject of ["both", "commit"] as const) test(`post-floor ${reject === "both" ? "rejected both" : "accepted fallback"}: queue and directive follow own IDs, not a reported outcome`, async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness({ reject }), first = await h.prepare(), op = await h.stage(), outcome = await h.floor(first)
        assert.equal(outcome.floor.accepted, reject === "both" ? "none" : "fallback")
        const again = await h.prepare()
        assert.equal(h.state.stagedOps[0], op)
        const suffix = h.notices.get(`prep:${id("next")}:floor`)
        if (reject === "both") {
            assert.equal(suffix, undefined)
            assert.equal(h.services.floorFacts(SESSION), undefined)
            await h.driver.hooks.prepared({ ...again.prepared, floor: { mode: "prepare", accepted: "commit" } })
            assert.equal(h.state.stagedOps[0], op, "a misleading prepared report is not proof")
        } else {
            // CP-ctx-094 C-2: the fallback retained the queue, so the post-floor suffix stores no bare figure while it stands.
            fullCarrier(suffix!.text, null)
            assert.equal(h.services.floorFacts(SESSION)!.acceptedReceipts[0].tier0Applied, false)
            assert.doesNotMatch(suffix!.text, /Your queued management/)
        }
        assert.equal(h.logs.some((line) => line.message === "Overflow queue-execution applied"), false)
        await h.drain()
    } finally { restore() }
})

for (const suffixWrite of ["throw", "refuse"] as const) test(`post-floor P10 ${suffixWrite}: suffix text/key consumed once across retries`, async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness({ suffixWrite }), first = await h.prepare(); await h.stage()
        assert.equal((await h.floor(first)).floor.accepted, "commit")
        await h.prepare()
        const captured = h.writes.filter((write) => write.key.endsWith(":floor"))
        assert.equal(captured.length, 1)
        fullCarrier(captured[0].text)
        await h.prepare("next", 1)
        await h.prepare("next", 2)
        assert.deepEqual(h.writes.filter((write) => write.key.endsWith(":floor")), captured)
        assert.equal(h.counts().ordinary, 1)
        assert.equal(h.counts().postFloor, 1)
        assert.notEqual(h.state.noticeDelivery.successfulKeys.phase?.key, captured[0].key, "failed stores never run suffix shown closures")
        await h.drain()
    } finally { restore() }
})

test("post-floor proof refuses same-amount foreign author or substituted record IDs", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        for (const foreign of ["author", "ids"] as const) {
            const h = await harness(), first = await h.prepare(), op = await h.stage()
            await foreignAcceptance(h, first, foreign)
            await h.prepare()
            assert.equal(h.state.stagedOps[0], op)
            assert.equal(h.services.floorFacts(SESSION), undefined)
            assert.equal(h.notices.has(`prep:${id("next")}:floor`), false)
            assert.equal(h.counts().postFloor, 0)
            assert.equal(h.state.lastOverflowProjection?.withholdingCapped ?? false, false)
            await h.drain()
        }
    } finally { restore() }
})

test("post-floor operation identity clears accepted snapshot only before any prepared, never closes ordinary phase", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness(), first = await h.prepare(), old = await h.stage()
        assert.equal((await h.floor(first)).floor.accepted, "commit")
        const fresh = { ...old }
        h.state.stagedOps.push(fresh)
        const revision = (await h.core.domain.view(SESSION, { presented: false })).revision
        const f = { ...first.current, revision }; h.driver.observeFacts(f); await h.driver.hooks.preRender(f)
        assert.deepEqual(h.state.stagedOps, [fresh], "same values are not the same staged operation")
        assert.equal(h.state.stagedOps[0], fresh)
        assert.equal(h.state.composedPlan.valid, false)
        assert.equal(h.state.contextAwareness.managementPhaseActive, true)
        assert.equal(h.state.executeCompletedPendingExit, false, "overflow never creates the explicit-execute latch")
        assert.equal(h.state.overflowQueueAppliedThisStep?.opCount, 1)
        await h.drain()
    } finally { restore() }
})

test("post-floor late NEW row ordinary key, then prepare suffix despite XR5's late-only prepared outcome", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness({ inputLimit: 1_000_000 }), first = await h.prepare()
        h.config.contextAwareness.overflowProtection.safetyMargin = 0
        h.config.contextAwareness.overflowProtection.operationalRoom = 1
        const late = await h.floor(first, "late")
        assert.equal(late.floor.accepted, "commit")
        const newRow = await h.prepare("recovery", 1)
        assert.equal(h.notices.has(`prep:${id("next")}:floor`), false)
        assert.ok(h.notices.has(`prep:${id("recovery")}`), "late recovery captures an ordinary draft, not a same-row floor suffix")
        const ordinary = h.notices.get(`prep:${id("recovery")}`)!
        fullCarrier(ordinary.text)
        assert.equal(h.counts().postFloor, 0, "late event belongs in the NEW row's ordinary draft")
        await h.stage()
        // Change the fixture's actual window (not its returned figure) to require a prepare
        // round after the one-output late recovery. M2a still computes the projection itself.
        h.window(12000)
        h.config.contextAwareness.overflowProtection.safetyMargin = 8000
        h.config.contextAwareness.overflowProtection.operationalRoom = 12000
        const reprojected = await h.prepare("recovery", 1)
        assert.equal(reprojected.projection.overTrigger, true)
        const second = await h.floor(reprojected)
        assert.equal(second.floor.accepted, "commit")
        const suffixRow = await h.prepare("recovery", 1)
        const suffix = h.notices.get(`prep:${id("recovery")}:floor`)!
        fullCarrier(suffix.text)
        assert.equal(h.notices.get(`prep:${id("recovery")}`)!.text, ordinary.text)
        assert.equal(h.state.stagedOps.length, 0)
        assert.deepEqual(h.services.floorFacts(SESSION)!.acceptedReceipts.map((receipt) => receipt.mode), ["late", "prepare"])
        await h.driver.hooks.prepared({ ...suffixRow.prepared, floor: late.floor })
        assert.equal(h.state.stagedOps.length, 0, "late-only report cannot strand an accepted prepare queue")
        const log = h.logs.findLast((line) => line.message === "Prepared observed")!
        assert.equal(log.data.ownFloorReturns, undefined, "R12: prepared no longer re-serializes floor proposals")
        assert.deepEqual(h.logs.filter((line) => line.message === "ICM floor returned").slice(-2)
            .map((line) => JSON.parse(line.data.floorReturn).mode), ["late", "prepare"])
        assert.equal(h.counts().ordinary, 2)
        assert.equal(h.counts().postFloor, 1)
        await h.drain()
    } finally { restore() }
})

test("post-floor ordinary second preRender/context makes no presentation commit and spends no clock", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness({ inputLimit: 1_000_000 })
        const first = await h.prepare(), before = await h.core.domain.view(SESSION, { presented: false })
        const retry = await h.prepare("next", 1), after = await h.core.domain.view(SESSION, { presented: false })
        assert.deepEqual(after.records, before.records)
        assert.deepEqual(after.commits, before.commits)
        assert.equal(h.counts().ordinary, 1)
        assert.equal(h.counts().postFloor, 0)
        assert.equal(h.counts().proofReads, 0)
        assert.deepEqual(retry.event.tail, first.event.tail)
        await h.drain()
    } finally { restore() }
})

test("post-floor context cannot consume a genuine receipt at facts older than its acceptance", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness(), first = await h.prepare(); await h.stage()
        assert.equal((await h.floor(first)).floor.accepted, "commit")
        // The floor's real preRender proof runs at the actual head. Only the context
        // bookkeeping is deliberately stale, a confusable negative for its revision gate.
        await h.prepare("next", 0, first.current.revision)
        assert.ok(h.services.floorFacts(SESSION)!.acceptedReceipts[0].revision > first.current.revision)
        assert.equal(h.counts().postFloor, 0)
        assert.equal(h.notices.has(`prep:${id("next")}:floor`), false)
        await h.prepare()
        assert.equal(h.counts().postFloor, 1)
        fullCarrier(h.notices.get(`prep:${id("next")}:floor`)!.text)
        await h.drain()
    } finally { restore() }
})

const smallCandidates = { body: "candidate body ".repeat(100), spare: "candidate spare ".repeat(100) }
const capWarning = /\d+ of \d+ recent outputs withheld; the remainder are still present/
for (const scenario of [
    { name: "capped", cap: 1, bodies: smallCandidates, selected: 1, capped: true },
    { name: "uncapped same candidates", cap: 16, bodies: smallCandidates, selected: 2, capped: false },
    { name: "cap reached but recovery met", cap: 1, bodies: {}, selected: 1, capped: false },
]) test(`post-floor census ${scenario.name}: real Core proof feeds the production factory's directive`, async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness(scenario.bodies)
        h.config.contextAwareness.overflowProtection.maxWithheldOutputs = scenario.cap
        const first = await h.prepare(), outcome = await h.floor(first)
        assert.equal(outcome.floor.accepted, "commit")
        assert.equal(h.services.floorFacts(SESSION), undefined, "a Core return alone publishes no census")
        const before = h.counts(), sent = await h.prepare()
        const notice = h.notices.get(`prep:${id("next")}:floor`)!.text
        if (scenario.capped) assert.match(notice, /1 of 2 recent outputs withheld; the remainder are still present/)
        else assert.doesNotMatch(notice, capWarning)
        const receipt = h.services.floorFacts(SESSION)!.acceptedReceipts[0]
        assert.deepEqual(receipt.census, { eligibleCount: 2, selectedCount: scenario.selected, withholdingCapped: scenario.capped })
        const actual = await h.core.domain.view(SESSION, { presented: false })
        assert.equal(actual.records.filter((record) => (record.meta as any)?.kind === "withholding").length, scenario.selected)
        assert.equal(h.state.lastOverflowProjection!.withheldCount, scenario.selected)
        assert.equal(h.state.lastOverflowProjection!.eligibleCount, 2)
        assert.equal(h.state.lastOverflowProjection!.withholdingCapped, scenario.capped)
        assert.equal(h.counts().proofReads - before.proofReads, 1, "the existing own-ID proof remains the only proof view")
        await h.driver.hooks.prepared({ ...sent.prepared, floor: outcome.floor })
        await h.drain()
    } finally { restore() }
})

test("post-floor census fallback: accepted fallback keeps its own denominator, not the rejected primary's", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness({ ...smallCandidates, reject: "commit" })
        h.config.contextAwareness.overflowProtection.maxWithheldOutputs = 1
        const first = await h.prepare(); await h.stage()
        const outcome = await h.floor(first)
        assert.equal(outcome.floor.accepted, "fallback")
        const batches = h.entry.floor!.offers[0].batches
        assert.deepEqual(batches.find((batch) => batch.name === "commit")!.census,
            { eligibleCount: 1, selectedCount: 1, withholdingCapped: false })
        assert.deepEqual(batches.find((batch) => batch.name === "fallback")!.census,
            { eligibleCount: 2, selectedCount: 1, withholdingCapped: true })
        assert.equal(h.services.floorFacts(SESSION), undefined)
        await h.prepare()
        assert.deepEqual(h.services.floorFacts(SESSION)!.acceptedReceipts[0].census,
            { eligibleCount: 2, selectedCount: 1, withholdingCapped: true })
        assert.match(h.notices.get(`prep:${id("next")}:floor`)!.text, /1 of 2 recent outputs withheld/)
        assert.equal(h.state.stagedOps.length, 1)
        await h.drain()
    } finally { restore() }
})

test("post-floor census late plus prepare: latest proved offer, not cumulative withholding or XR5 report", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness({ ...smallCandidates, inputLimit: 1_000_000 })
        h.config.contextAwareness.overflowProtection.maxWithheldOutputs = 1
        const first = await h.prepare(), late = await h.floor(first, "late")
        assert.equal(late.floor.accepted, "commit")
        await h.prepare("recovery", 1)
        assert.match(h.notices.get(`prep:${id("recovery")}`)!.text, /1 of 2 recent outputs withheld/)
        await h.stage()
        h.window(12000)
        h.config.contextAwareness.overflowProtection.safetyMargin = 8000
        const reprojected = await h.prepare("recovery", 1)
        assert.equal(reprojected.projection.overTrigger, true)
        assert.equal((await h.floor(reprojected)).floor.accepted, "commit")
        const sent = await h.prepare("recovery", 1)
        const receipts = h.services.floorFacts(SESSION)!.acceptedReceipts
        assert.deepEqual(receipts.map((receipt) => [receipt.mode, receipt.census]), [
            ["late", { eligibleCount: 2, selectedCount: 1, withholdingCapped: true }],
            ["prepare", { eligibleCount: 0, selectedCount: 0, withholdingCapped: false }],
        ])
        assert.equal(h.state.overflowWithheldOutputs.size, 1, "the older withheld result still exists")
        assert.equal(h.state.lastOverflowProjection!.withheldCount, 0, "selected count belongs to the latest event, not all active records")
        assert.equal(h.state.lastOverflowProjection!.eligibleCount, 0)
        assert.doesNotMatch(h.notices.get(`prep:${id("recovery")}:floor`)!.text, capWarning)
        await h.driver.hooks.prepared({ ...sent.prepared, floor: late.floor })
        assert.equal(h.services.floorFacts(SESSION)!.acceptedReceipts.length, 2)
        await h.drain()
    } finally { restore() }
})

test("post-floor census foreign proof: offered counts never become accepted renderer facts", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        for (const foreign of ["author", "ids"] as const) {
            const h = await harness(smallCandidates)
            h.config.contextAwareness.overflowProtection.maxWithheldOutputs = 1
            const first = await h.prepare()
            await foreignAcceptance(h, first, foreign)
            assert.equal(h.entry.floor!.offers[0].batches[0].census!.withholdingCapped, true)
            const queued = [...h.state.stagedOps]
            // An independently open phase makes the ordinary production renderer consume the
            // fresh records, even though there is no accepted ICM floor event/census.
            h.state.contextAwareness.activated = true
            h.state.contextAwareness.managementPhaseActive = true
            await h.prepare("foreign")
            assert.equal(h.services.floorFacts(SESSION), undefined)
            assert.equal(h.state.lastOverflowProjection!.withholdingCapped, false)
            assert.equal(h.state.lastOverflowProjection!.eligibleCount, 0, "unknown is not inferred from visible committed items")
            assert.deepEqual(h.state.stagedOps, queued)
            assert.equal(h.notices.has(`prep:${id("foreign")}:floor`), false)
            assert.equal(h.counts().postFloor, 0)
            assert.doesNotMatch(buildOverflowDirectiveText(h.state, h.config, "refuse"), capWarning)
            await h.drain()
        }
    } finally { restore() }
})

test("post-floor census unknown metadata: no warning and no added view/body/proof calls", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const h = await harness(smallCandidates)
        h.config.contextAwareness.overflowProtection.maxWithheldOutputs = 1
        const first = await h.prepare(); assert.equal((await h.floor(first)).floor.accepted, "commit")
        const sent = await h.prepare(), proofReads = h.counts().proofReads
        const render = async (revision = sent.current.revision) => {
            const before = h.io()
            await h.services.renderAfterFloor(sent.event, { ...sent.current, revision }, h.entry)
            const after = h.io()
            return { viewCalls: after.viewCalls - before.viewCalls, bodyCalls: after.bodyCalls - before.bodyCalls }
        }
        const withCensus = await render()
        assert.match(buildOverflowDirectiveText(h.state, h.config, "refuse"), capWarning)
        const staleFacts = await render(first.current.revision)
        assert.doesNotMatch(buildOverflowDirectiveText(h.state, h.config, "refuse"), capWarning)
        const facts = h.entry.floor!.facts!
        h.entry.floor!.facts = { ...facts, acceptedReceipts: facts.acceptedReceipts.map((receipt) => ({ ...receipt, census: undefined })) }
        const withoutCensus = await render()
        assert.doesNotMatch(buildOverflowDirectiveText(h.state, h.config, "refuse"), capWarning)
        assert.equal(h.state.lastOverflowProjection!.withholdingCapped, false)
        assert.equal(h.state.lastOverflowProjection!.eligibleCount, 0)
        assert.deepEqual(withCensus, withoutCensus)
        assert.deepEqual(withCensus, staleFacts)
        assert.deepEqual(withCensus, { viewCalls: 1, bodyCalls: 1 }, "each production render keeps its one existing fresh read")
        assert.equal(h.counts().proofReads, proofReads, "consumption never proves the IDs a second time")
        await h.drain()
    } finally { restore() }
})
