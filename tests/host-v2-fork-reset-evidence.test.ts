import assert from "node:assert/strict"
import { test } from "node:test"
import { Message } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts } from "../.c0/packages/core/test/acf/context/suite"
import { id, row, model, request, usage } from "./host-v2-services-fixture"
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

/** EVIDENCE, NOT POLICY ACCEPTANCE. CP036 §8.3's child-local prerequisite and
 * CP074's general K8-copy account still need director reconciliation. This test
 * reports either result after the FIRST actual factory context policy; it does
 * not make inherited true desirable or encode desired false as an unexplained red.
 * K8 seeds are schema-valid fixture preconditions, NOT evidence that an application
 * earned them. C0 public transactions/fork/lifecycle + production assembly/services;
 * no native runner, historical import graph, private Core API or token/clock repair.
 */
test("fork reset evidence: first factory context observations, restart and own-writer controls (not acceptance)", async (t) => {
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
        row(2, "fork_reading", "assistant", { content: [{ type: "text", text: "findings" }], tokens: usage() }),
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
        const context: ContextDomain = {
            register: async (input) => {
                registered = input
                for (const core of cores.values()) handles.push(await core.domain.register(input))
                return { dispose: async () => { await Promise.all(handles.map((handle) => handle.dispose())) } }
            },
            view: (sid, options) => coreFor(sid).domain.view(sid, options),
            bodies: (sid, ids, options) => coreFor(sid).domain.bodies(sid, ids, options),
            readings: (sid, options) => coreFor(sid).domain.readings(sid, options),
            commit: (sid, input) => coreFor(sid).domain.commit(sid, input),
            release: (sid) => coreFor(sid).domain.release(sid),
            reenroll: (sid) => coreFor(sid).domain.reenroll(sid),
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
        return { runtime, captures,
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
        const seq = Math.max(...before.rows.map((item) => item.seq)) + 1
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
        // Mechanism-only: with all other gates controlled, the ACTUAL evidence bit
        // governs eligibility. Either child result is reported, not accepted policy.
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
    const fork = parent.drive.fork({ sessionID: childID, eventID: "evt_fork_reset_evidence", through: 2 })
    const forkSnapshot = structuredClone(fork.snapshot)
    assert.equal(decodeIcmV2State(forkSnapshot.state).capacityManagementOccurred, true,
        "the typed Core fork actually copied the precondition; otherwise inheritance is vacuous")
    const child = createFake([], { sessionID: childID, snapshot: structuredClone(forkSnapshot), budgets })
    await warm.add(childID, child)
    await child.drive.lifecycle(fork.event)
    assert.ok(warm.runtime.owner.sessions.get(childID)?.policy, "typed lifecycle must publish the actual child")
    const warmFirst = await observe(warm, child, childID, "warm_child_first_context")
    assert.equal(warmFirst.count, parentFirst.count, "diagnostic resetCount may copy independently of authority")

    // Fresh owner/driver/accounting stores: one same-SID restart (NO fork), and
    // a cold child from the original public fork snapshot, without a delivered event.
    assert.equal(parentSnapshot.fork, undefined)
    const restarted = createFake([], { sessionID: SESSION, snapshot: parentSnapshot, budgets })
    const coldChild = createFake([], { sessionID: childID, snapshot: structuredClone(forkSnapshot), budgets })
    const cold = await attach(new Map([[SESSION, restarted], [childID, coldChild]]))
    t.after(() => cold.runtime.dispose())
    const restartFirst = await observe(cold, restarted, SESSION, "restart_first_context")
    assert.equal(restartFirst.evidence, true, "ordinary same-session restart preserves its own evidence")
    assert.equal(restartFirst.latch, true, "ordinary same-session restart preserves the presentation latch")
    assert.equal(restartFirst.count, parentFirst.count)
    const coldFirst = await observe(cold, coldChild, childID, "cold_child_first_context")
    assert.equal(coldFirst.count, parentFirst.count)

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
    // producer. A future fork-only repair must not repeatedly erase later own K8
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
    t.diagnostic(JSON.stringify({ scope: "C0 mechanism evidence, not CP036/CP074 policy acceptance",
        preconditions: "normalized K8 seeds, not an observed application producer; no compaction",
        parentFirst, warmFirst, restartFirst, coldFirst, noEvidence, ownLater,
        sourceHypothesis: { warm: warmFirst.evidence ? "survives first context" : "refuted by first context",
            cold: coldFirst.evidence ? "survives first context" : "refuted by first context" }, logs }))
})
