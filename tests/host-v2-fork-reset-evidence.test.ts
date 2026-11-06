import assert from "node:assert/strict"
import { test } from "node:test"
import { Message } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, fixtureRows, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { id, row, model, request, usage, harness, initialRows } from "./host-v2-services-fixture"
import { deepCloneConfig, defaultConfig } from "../lib/config"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter"
import { Activation } from "../lib/host/v2/activation"
import { assembleIcmV2Driver } from "../lib/host/v2/assembly"
import { createIcmV2DriverServices } from "../lib/host/v2/driver-services"
import { loadIcmV2State } from "../lib/host/v2/loaded-state"
import { createIcmV2State, decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import { evaluateResetEligibility, resolveManagementCapabilities } from "../lib/state/reset-eligibility"
import type { ContextDomain } from "../lib/host/v2/owner-contract"
import type { IcmV2ContextEvent } from "../lib/host/v2/request-driver"

/** User1100 adopts CP036 §8.3's child-local prerequisite alongside CP074/R50.
 * Assert the adopted rule after the FIRST actual factory context policy, not
 * merely restorePolicyHistory. This is functional C0 evidence, not port acceptance.
 * K8 seeds are schema-valid fixture preconditions, NOT evidence that an application
 * earned them. C0 public transactions/fork/lifecycle + production assembly/services;
 * no native runner, historical import graph, private Core API or token/clock repair.
 */
test("fork reset policy: first factory context clears inherited evidence; restart and own history survive", async (t) => {
    const config = deepCloneConfig(defaultConfig)
    config.compactionAuto = false
    config.snapshots = "off"
    config.manageNotification = "off"
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.modelModes = {}
    config.tools.settings.appliedCallPlaceholders = false
    const logs: string[] = []
    const logger: any = { debug() {}, info() {}, warn: (text: string) => logs.push(text),
        error: (text: string) => logs.push(text), forSession: () => logger }
    const ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    type Core = ReturnType<typeof createFake>
    const budgets = { preRender: 5000, lifecycle: 5000 } // functional witness, not a timing gate
    const parent = createFake([
        row(1, "fork_goal", "user", { text: "Investigate the evidence" }),
    ], { sessionID: SESSION, budgets })

    // Session routing is only a public-domain adapter. Every policy/lifecycle/
    // accounting callback below is the production assembly's actual factory.
    const attach = async (cores: Map<typeof SESSION, Core>) => {
        const handles: Array<{ dispose(): Promise<void> }> = []
        let registered!: Parameters<ContextDomain["register"]>[0]
        const coreFor = (sessionID: typeof SESSION) => {
            const core = cores.get(sessionID)
            assert.ok(core, `no C0 backend for ${sessionID}`)
            return core
        }
        const writes: Array<{ sessionID: typeof SESSION; state: boolean }> = []
        const [anyCore] = cores.values()
        assert.ok(anyCore, "an adapter needs at least one C0 backend")
        const context: ContextDomain = {
            // Every fake exposes the same frozen Core API constants; this adapter only routes sessions.
            api: anyCore.domain.api,
            register: async (input) => {
                registered = input
                for (const core of cores.values()) handles.push(await core.domain.register(input))
                return { dispose: async () => { await Promise.all(handles.map((handle) => handle.dispose())) } }
            },
            view: (sid, options) => coreFor(sid).domain.view(sid, options),
            bodies: (sid, ids, options) => coreFor(sid).domain.bodies(sid, ids, options),
            readings: (sid, options) => coreFor(sid).domain.readings(sid, options),
            commit: (sid, input) => {
                writes.push({ sessionID: sid, state: input.state !== undefined })
                return coreFor(sid).domain.commit(sid, input)
            },
        }
        let onContext!: (event: IcmV2ContextEvent) => Promise<void>
        const captures: string[] = []
        const ctx: any = { context,
            session: {
                hook: async (name: string, callback: typeof onContext) => {
                    assert.equal(name, "context"); onContext = callback
                    return { dispose: async () => {} }
                },
                synthetic: async () => { throw new Error("allow-only witness must not store notices") },
            },
            model: { transform: async () => ({ dispose: async () => {} }) },
            event: { subscribe: (input: { signal: AbortSignal }) => (async function* () {
                await new Promise<void>((done) => input.signal.addEventListener("abort", () => done(), { once: true }))
            })() },
        }
        const runtime = await assembleIcmV2Driver(ctx, new Activation(), { config, logger,
            isSubagent: async () => false, toast: async (body) => { logs.push(body.message) },
            services: (getSlot) => {
                const actual = createIcmV2DriverServices({ context, config, logger, ordinaryCounters,
                    getSlot, applied() {}, queueDropped() {} })
                return { ...actual, reconcile: async (...args) => {
                    const result = await actual.reconcile(...args)
                    assert.ok(args[0].assistantMessageID, "this evidence fixture must reconcile an actual assistant row")
                    captures.push(args[0].assistantMessageID)
                    return result
                } }
            },
        })
        assert.ok(runtime)
        return { runtime, captures, writes,
            add: async (sid: typeof SESSION, core: Core) => {
                cores.set(sid, core); handles.push(await core.domain.register(registered))
            },
            context: (event: IcmV2ContextEvent) => onContext(event),
        }
    }
    const warm = await attach(new Map([[SESSION, parent]]))
    t.after(() => warm.runtime.dispose())
    await parent.drive.enroll(facts())
    const initial = await parent.domain.view(SESSION, { presented: false, boundary: "latest" })
    await parent.drive.prepared({ sessionID: SESSION, assistantMessageID: id("fork_reading"), attempt: 0,
        revision: initial.revision, boundary: model, request: request([]) })
    const readingSeq = parent.drive.snapshot().clock + 1
    parent.drive.append(row(readingSeq, "fork_reading", "assistant", { content: [{ type: "text", text: "findings" }], tokens: usage() }))
    parent.drive.reading({ assistantMessageID: id("fork_reading"), tokens: usage() })
    const seed = { ...createIcmV2State(), writerSessionID: SESSION, activated: true,
        capacityManagementOccurred: true, resetNoticeShown: true, resetCount: 3 }
    const seeded = await parent.domain.commit(SESSION, { base: initial.revision, author: { kind: "operator" },
        records: [], state: encodeIcmV2State(seed) })
    assert.equal(seeded.ok, true, JSON.stringify(seeded))

    const observe = async (world: typeof warm, core: Core, sid: typeof SESSION, name: string) => {
        const before = await core.domain.view(sid, { presented: false, boundary: "latest" })
        assert.equal(before.rows.some((item) => item.type === "compaction"), false)
        assert.equal((await loadIcmV2State(core.domain, sid, before)).resetOwed, false,
            "a compaction reset would confound this fork-evidence witness")
        const seq = core.drive.snapshot().clock + 1
        core.drive.append(row(seq, name, "assistant", { content: [], time: { created: seq * 100 } }))
        const current = await core.domain.view(sid, { presented: false, boundary: "latest" })
        const reading = (await core.domain.readings(sid, {})).at(-1)
        await core.drive.preRender({ ...facts(current.revision, sid), reading,
            notices: { requestOnly: "allow", source: "user" },
            capacity: { context: 1_000_000, input: 1_000_000, output: 32000, auto: false, ceiling: 968000 } })
        const policy = world.runtime.owner.sessions.get(sid)?.policy
        assert.ok(policy, `actual owner cold publication failed: ${logs.join("; ")}`)
        const beforeContext = { evidence: policy.capacityManagementOccurred, latch: policy.resetNoticeShown,
            count: policy.resetCount }
        // Exactly the text-only canonical cases present in this fixture, read from
        // C0's presented bodies. This is not a native converter or fabricated graph.
        const messages = (await core.domain.bodies(sid, undefined, { presented: true, boundary: model })).map((stored) => {
            if (stored.type === "user") return Message.make({ id: stored.id, role: "user", content: [Message.text(stored.text)] })
            assert.equal(stored.type, "assistant")
            assert.ok(stored.type === "assistant")
            return Message.make({ id: stored.id, role: "assistant", content: stored.content.map((part) => {
                assert.ok(part.type === "text"); return Message.text(part.text)
            }) })
        })
        const event: IcmV2ContextEvent = { sessionID: sid, assistantMessageID: id(name), agent: facts().agent,
            model, messages, system: [{ type: "text", text: "Core instructions" }], tail: [],
            notices: { requestOnly: "allow", source: "user" },
            tools: { prune: { description: "prune", input: {} },
                "execute-management": { description: "execute", input: {} } } }
        await world.context(event)
        assert.equal(world.captures.filter((value) => value === id(name)).length, 1,
            "the real factory reconcile must finish, not just restoration or the fallback prompt")
        const capabilities = resolveManagementCapabilities(policy, config)
        assert.equal(capabilities.hasUsableManagementAndExecutePath, true)
        assert.equal(policy.contextAwareness.activated, true)
        assert.equal(policy.resetActive, false)
        assert.equal(policy.cooldownPending, false)
        assert.equal(policy.stagedOps.length, 0)
        const eligibility = evaluateResetEligibility(policy, config, capabilities)
        // The shared predicate follows the actual context's evidence. The distinct
        // adopted child policy is asserted below, not inferred from this tautology.
        assert.deepEqual(eligibility, policy.capacityManagementOccurred
            ? { eligible: true } : { eligible: false, code: "capacity-management-required" })
        const text = JSON.stringify(event.tail)
        return { beforeContext, evidence: policy.capacityManagementOccurred, latch: policy.resetNoticeShown,
            count: policy.resetCount, eligibility, offeredPath: capabilities.hasUsableManagementAndExecutePath,
            availabilityNotice: text.includes("IN-SESSION RESET AVAILABLE"),
            accumulation: { counter: policy.accumulationCounter, anchor: policy.accumulationAnchor,
                needsDerive: policy.accumulationNeedsDerive },
            countAfterContext: policy.contextAwareness.lastTokenCount }
    }
    const parentFirst = await observe(warm, parent, SESSION, "parent_first_context")
    assert.equal(parentFirst.evidence, true)
    assert.equal(parentFirst.latch, true)
    assert.equal(parentFirst.count, 3)
    const parentView = structuredClone(await parent.domain.view(SESSION, { presented: false, boundary: "latest" }))
    const parentSnapshot = structuredClone(parent.drive.snapshot())
    const childID = "ses_fork_reset_evidence" as typeof SESSION
    const fork = parent.drive.fork({ sessionID: childID, eventID: "evt_fork_reset_evidence", through: readingSeq })
    const forkSnapshot = structuredClone(fork.snapshot)
    assert.equal(decodeIcmV2State(forkSnapshot.state).capacityManagementOccurred, true,
        "the typed Core fork actually copied the precondition; otherwise inheritance is vacuous")
    assert.equal(decodeIcmV2State(forkSnapshot.state).resetNoticeShown, true)
    const child = createFake([], { sessionID: childID, snapshot: structuredClone(forkSnapshot), budgets })
    await warm.add(childID, child)
    await child.drive.lifecycle(fork.event)
    assert.ok(warm.runtime.owner.sessions.get(childID)?.policy, "typed lifecycle must publish the actual child")
    const warmFirst = await observe(warm, child, childID, "warm_child_first_context")
    assert.equal(warmFirst.evidence, false, "User1100/CP036: the warm child has earned no local reset prerequisite")
    assert.equal(warmFirst.latch, false)
    assert.deepEqual(warmFirst.eligibility, { eligible: false, code: "capacity-management-required" })
    assert.equal(warmFirst.count, parentFirst.count, "diagnostic resetCount may copy independently of authority")
    assert.equal(warmFirst.availabilityNotice, false)
    assert.ok(warm.writes.some((write) => write.sessionID === SESSION && write.state),
        "the write observer sees the parent's real initial policy/anchor write")
    // R-92: the child's first reading binds in the child, and v1 saves a session's own binding with its
    // first write. That is the one real writer here; the clamp alone still adds none, so the write carries
    // the load-normalized clamp and writer stamp and changes nothing else but the child's own binding.
    assert.equal(warm.writes.filter((write) => write.sessionID === childID && write.state).length, 1,
        "the child's own reading binding is its one K8 write")
    const copied = decodeIcmV2State(forkSnapshot.state)
    const written = decodeIcmV2State((await child.domain.view(childID, { presented: false, boundary: "latest" })).state)
    assert.equal(copied.readingBinding?.binding.sessionId, SESSION, "fixture: the fork copied the parent's binding")
    assert.equal(written.readingBinding?.binding.sessionId, childID, "the child saves its own binding, never the copy")
    assert.deepEqual({ ...written, readingBinding: copied.readingBinding },
        { ...copied, capacityManagementOccurred: false, resetNoticeShown: false, writerSessionID: childID },
        "beyond its own binding, the write is the load-normalized copy: current policy authority, not the copied flags")

    // Fresh owner/driver/accounting stores: one same-SID restart (NO fork), and
    // a cold child from the original public fork snapshot, without a delivered event.
    assert.equal(parentSnapshot.fork, undefined)
    const restarted = createFake([], { sessionID: SESSION, snapshot: parentSnapshot, budgets })
    const coldChild = createFake([], { sessionID: childID, snapshot: structuredClone(forkSnapshot), budgets })
    const cold = await attach(new Map([[SESSION, restarted], [childID, coldChild]]))
    t.after(() => cold.runtime.dispose())
    assert.equal(cold.runtime.owner.sessions.has(childID), false, "the cold child starts with no owner entry")
    const restartFirst = await observe(cold, restarted, SESSION, "restart_first_context")
    assert.equal(restartFirst.evidence, true, "ordinary same-session restart preserves its own evidence")
    assert.equal(restartFirst.latch, true, "ordinary same-session restart preserves the presentation latch")
    assert.equal(restartFirst.count, parentFirst.count)
    const coldFirst = await observe(cold, coldChild, childID, "cold_child_first_context")
    assert.equal(coldFirst.evidence, false, "User1100/CP036: a missed fork callback cannot inherit reset eligibility")
    assert.equal(coldFirst.latch, false)
    assert.deepEqual(coldFirst.eligibility, { eligible: false, code: "capacity-management-required" })
    assert.equal(coldFirst.count, parentFirst.count)
    assert.equal(coldFirst.availabilityNotice, false)
    // R-92, as for the warm child above: its own binding is its one write, carrying only load normalization.
    assert.equal(cold.writes.filter((write) => write.sessionID === childID && write.state).length, 1)
    const coldWritten = decodeIcmV2State((await coldChild.domain.view(childID, { presented: false, boundary: "latest" })).state)
    assert.equal(coldWritten.readingBinding?.binding.sessionId, childID)
    assert.deepEqual({ ...coldWritten, readingBinding: copied.readingBinding },
        { ...copied, capacityManagementOccurred: false, resetNoticeShown: false, writerSessionID: childID })

    // The first REAL ordinary write must carry the normalized flags forward.
    // An actually bound own C0 response reading drives the existing ordinary
    // anchor event; no phase clock, interval or token anchor is manually changed.
    const growthBase = await coldChild.domain.view(childID, { presented: false, boundary: "latest" })
    // Commit revisions share the durable sequence (the binding write above took one), so the clock, not max(row seq).
    const growthSeq = coldChild.drive.snapshot().clock + 1
    coldChild.drive.append(row(growthSeq,
        "child_actual_growth", "user", { text: "additional actual work ".repeat(200) }))
    const ownUsage = { ...usage(), input: 10099 }
    coldChild.drive.append(row(growthSeq + 1, "child_earned_reading", "assistant",
        { content: [{ type: "text", text: "own response" }], tokens: ownUsage }))
    await coldChild.drive.prepared({ sessionID: childID, assistantMessageID: id("child_earned_reading"), attempt: 0,
        revision: growthBase.revision, boundary: model, request: request([]) })
    coldChild.drive.reading({ assistantMessageID: id("child_earned_reading"), tokens: ownUsage })
    const afterFirstWrite = await observe(cold, coldChild, childID, "child_first_policy_write")
    const firstStored = decodeIcmV2State((await coldChild.domain.view(childID,
        { presented: false, boundary: "latest" })).state)
    t.diagnostic(JSON.stringify({ firstOrdinaryWrite: afterFirstWrite,
        stored: { writer: firstStored.writerSessionID, evidence: firstStored.capacityManagementOccurred,
            latch: firstStored.resetNoticeShown, epoch: firstStored.checkpointEpoch },
        writes: cold.writes.filter((write) => write.sessionID === childID && write.state).length }))
    assert.ok(cold.writes.some((write) => write.sessionID === childID && write.state),
        "an actual ordinary event must cause a real policy write, or this is not a first-writer witness")
    assert.equal(firstStored.writerSessionID, childID)
    assert.equal(firstStored.resetCount, parentFirst.count, "the ordinary writer keeps the copied diagnostic non-authorizing")
    assert.equal(firstStored.capacityManagementOccurred, false, "the first writer cannot launder parent evidence into child authority")
    assert.equal(firstStored.resetNoticeShown, false, "the first writer cannot revive the parent's notice latch")
    assert.equal(afterFirstWrite.evidence, false)
    assert.equal(afterFirstWrite.latch, false)
    assert.equal(afterFirstWrite.count, parentFirst.count)

    // Confusable negative through the SAME warm reconcile/context path: all other
    // eligibility gates remain open, but an own-session history seed lacks evidence.
    const absentView = await coldChild.domain.view(childID, { presented: false, boundary: "latest" })
    const absent = { ...decodeIcmV2State(absentView.state), writerSessionID: childID,
        capacityManagementOccurred: false, resetNoticeShown: false }
    const absentWrite = await coldChild.domain.commit(childID, { base: absentView.revision, author: { kind: "operator" },
        records: [], state: encodeIcmV2State(absent) })
    assert.equal(absentWrite.ok, true, JSON.stringify(absentWrite))
    await coldChild.drive.lifecycle({ type: "reconcile", sessionID: childID })
    const noEvidence = await observe(cold, coldChild, childID, "own_child_no_evidence_context")
    assert.equal(noEvidence.evidence, false)
    assert.deepEqual(noEvidence.eligibility, { eligible: false, code: "capacity-management-required" })

    // A separate normalized OWN-session precondition, not a claimed application
    // producer. The fork-only repair must not repeatedly erase later own K8
    // history merely because Core's durable fork metadata remains on the view.
    const ownView = await coldChild.domain.view(childID, { presented: false, boundary: "latest" })
    const own = { ...decodeIcmV2State(ownView.state), writerSessionID: childID,
        capacityManagementOccurred: true, resetNoticeShown: true, resetCount: 4 }
    const ownWrite = await coldChild.domain.commit(childID, { base: ownView.revision, author: { kind: "operator" },
        records: [], state: encodeIcmV2State(own) })
    assert.equal(ownWrite.ok, true, JSON.stringify(ownWrite))
    for (let n = 0; n < 2; n++) await coldChild.drive.lifecycle({ type: "reconcile", sessionID: childID })
    const ownLater = await observe(cold, coldChild, childID, "own_child_later_context")
    assert.equal(ownLater.evidence, true)
    assert.equal(ownLater.latch, true)
    assert.equal(ownLater.count, 4)
    assert.deepEqual(await parent.domain.view(SESSION, { presented: false, boundary: "latest" }), parentView,
        "child fork, lifecycle, first context and own-history controls never mutate the original parent")
    t.diagnostic(JSON.stringify({ scope: "User1100/CP036 adopted child policy on C0, not whole-port acceptance",
        preconditions: "normalized K8 seeds, not an observed application producer; no compaction",
        parentFirst, warmFirst, restartFirst, coldFirst, noEvidence, ownLater,
        quietChildK8Writes: warm.writes.filter((write) => write.sessionID === childID && write.state).length,
        logs }))
})

// Direct normalizer boundary cases: schema-valid K8 seeds, but every population,
// fork horizon and seq-0 status comes from public C0 rows/drive/snapshot/view.
// These do not claim an actual reset command or capacity-application producer.
//
// Boundary provenance. Native compaction is off under an accepted owner, so no case appends a native
// compaction row beneath one. A boundary that already exists in the parent (completedAt, runningZero) is a
// checkpoint stored BEFORE enrollment: these are pure loadIcmV2State verdicts that need a boundary at a
// chosen sequence (20, 50 and the seq-0 status proof), which a real handover, always written at the
// session's next sequence, cannot supply. The one boundary that exists only in the child's own history
// ("handover") is a real handover and return in the child, so its expected marker is the real boundary seq.
const normalizationCases: Array<{
    name: string
    kind: "own" | "immediate" | "multi-hop" | "transfer"
    marker: number | null
    completedAt?: number
    runningZero?: boolean
    handover?: true
    reset: boolean
    normalized: number | null | "handover"
}> = [
    { name: "own processed marker", kind: "own", marker: 20, completedAt: 20, reset: false, normalized: 20 },
    { name: "own later processed marker", kind: "own", marker: 100, completedAt: 20, reset: false, normalized: 100 },
    { name: "own vanished compaction", kind: "own", marker: 100, reset: false, normalized: 100 },
    { name: "own newer compaction", kind: "own", marker: 20, completedAt: 50, reset: true, normalized: 50 },
    { name: "immediate no compaction", kind: "immediate", marker: 100, reset: false, normalized: null },
    { name: "immediate covered compaction", kind: "immediate", marker: 100, completedAt: 20, reset: false, normalized: 20 },
    { name: "immediate unprocessed marker", kind: "immediate", marker: null, completedAt: 20, reset: true, normalized: 20 },
    { name: "immediate newer than horizon", kind: "immediate", marker: 100, handover: true, reset: true, normalized: "handover" },
    { name: "multi-hop no compaction", kind: "multi-hop", marker: 100, reset: false, normalized: null },
    { name: "multi-hop conservative reset", kind: "multi-hop", marker: 100, completedAt: 20, reset: true, normalized: 20 },
    { name: "non-fork foreign transfer", kind: "transfer", marker: 100, reset: false, normalized: null },
    { name: "non-fork foreign compaction", kind: "transfer", marker: 100, completedAt: 20, reset: true, normalized: 20 },
    { name: "seq-zero completed proof", kind: "own", marker: null, completedAt: 0, reset: true, normalized: 0 },
    { name: "seq-zero running negative", kind: "own", marker: null, runningZero: true, reset: false, normalized: null },
]
for (const scenario of normalizationCases) test(`fork reset normalization: ${scenario.name}`, async () => {
    const compaction = (seq: number, completed: boolean) => {
        const source = fixtureRows().find((item) => item.message.id === (completed ? "msg_compaction" : "msg_compacting"))!
        return { seq, message: decodeRow({ ...source.message, id: id(`fork_compaction_${seq}`),
            time: { ...source.message.time, created: seq } }) }
    }
    const checkpoint = scenario.completedAt !== undefined ? [compaction(scenario.completedAt, true)]
        : scenario.runningZero ? [compaction(0, false)] : []
    const h = await harness(undefined, checkpoint.length ? { rows: [...initialRows(), ...checkpoint] } : {})
    try {
        const seed = { ...createIcmV2State(), writerSessionID: SESSION, activated: true,
            checkpointEpoch: 7, managementCycleCount: 9, resetCount: 3, blockLabelHighWater: 42,
            capacityManagementOccurred: true, resetNoticeShown: true, initManagementUsedThisEpoch: true,
            accumulationAnchor: 4321, compactionProcessedSeq: scenario.marker,
            stats: { manageTokenCounter: 17, totalManageTokens: 81 } }
        const base = await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
        const seeded = await h.core.domain.commit(SESSION, { base: base.revision, author: { kind: "operator" },
            records: [], state: encodeIcmV2State(seed) })
        assert.equal(seeded.ok, true, JSON.stringify(seeded))
        let core = h.core, sessionID = SESSION
        const through = scenario.completedAt ?? 3
        if (scenario.kind === "immediate" || scenario.kind === "multi-hop") {
            sessionID = "ses_reset_normalization_child" as typeof SESSION
            const fork = core.drive.fork({ sessionID, eventID: "evt_reset_normalization_child", through })
            core = createFake([], { sessionID, snapshot: fork.snapshot })
            if (scenario.kind === "multi-hop") {
                sessionID = "ses_reset_normalization_grandchild" as typeof SESSION
                const next = core.drive.fork({ sessionID, eventID: "evt_reset_normalization_grandchild", through })
                core = createFake([], { sessionID, snapshot: next.snapshot })
            }
        } else if (scenario.kind === "transfer") {
            sessionID = "ses_reset_normalization_transfer" as typeof SESSION
            core = createFake([], { sessionID, snapshot: h.core.drive.snapshot() })
        }
        let handed: Awaited<ReturnType<typeof core.drive.handover>>
        if (scenario.handover) {
            // The child copied the owner state, so it can really hand over and return. The boundary is newer
            // than the fork horizon (the parent's through), the property this case is about.
            handed = await core.drive.handover({}, facts())
            assert.ok(handed, "the forked child must have owner state to hand over")
            assert.equal(await core.drive.returned(), true)
        }
        const expectedMarker = scenario.normalized === "handover" ? handed!.boundary.seq : scenario.normalized
        const view = await core.domain.view(sessionID, { presented: false, boundary: "latest" })
        const frozen = structuredClone(view)
        const forked = scenario.kind === "immediate" || scenario.kind === "multi-hop"
        assert.equal(!!view.fork, forked, "the public drive, not a hand-authored view, supplies fork provenance")
        let bodies = 0
        const loaded = await loadIcmV2State({ bodies: async (...args) => {
            bodies++
            assert.deepEqual(args[1], [id("fork_compaction_0")], "only seq-0 proof may read a body")
            return core.domain.bodies(...args)
        } }, sessionID, view)
        assert.equal(loaded.resetOwed, scenario.reset, "R50 marker/horizon verdict stays independent of the fork clamp")
        assert.deepEqual(loaded.state, { ...seed, writerSessionID: sessionID,
            compactionProcessedSeq: expectedMarker,
            capacityManagementOccurred: !(forked || scenario.reset), resetNoticeShown: !(forked || scenario.reset),
            initManagementUsedThisEpoch: !scenario.reset, accumulationAnchor: scenario.reset ? null : 4321 },
            "only the two fork flags clear without an owed compaction; epoch, diagnostic, stats and anchor survive")
        assert.equal(bodies, scenario.completedAt === 0 || scenario.runningZero ? 1 : 0)
        assert.deepEqual(view, frozen, "normalization never mutates its raw view or copied K8 blob")
        assert.deepEqual(await core.domain.view(sessionID, { presented: false, boundary: "latest" }), frozen,
            "normalization performs no Core state/record write")
    } finally { await h.close() }
})
