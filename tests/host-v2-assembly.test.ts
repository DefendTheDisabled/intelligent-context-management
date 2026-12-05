import assert from "node:assert/strict"
import { test } from "node:test"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import type { Logger } from "../lib/logger"
import type { IcmV2ContextEvent } from "../lib/host/v2/request-driver"
import type { IcmV2OwnerSession } from "../lib/host/v2/owner"
import { assembleIcmV2Driver } from "../lib/host/v2/assembly"
import { setContextReceiptTrustForTests } from "../lib/host/v2/owner"
import { ICM_NOT_MANAGING, tenureStartOf } from "../lib/host/v2/handover"
import { Activation } from "../lib/host/v2/activation"
import { accumulationAnchorFor, encodeIcmV2State } from "../lib/host/v2/state"
import { rememberNoticeKey } from "../lib/state/notice-delivery"
import { reconcileIcmV2Phases } from "../lib/host/v2/phases"
import { setContextCount } from "../lib/state/context-count"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import { createFake, type Snapshot } from "../.c0/packages/core/test/acf/context/fake"
import { sessionRows } from "./host-v2-c0-sessions"
import { fixtureRows, facts, SESSION, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import type { Session } from "@opencode/schema/session"
import { decodeIcmV2State } from "../lib/host/v2/state"

function deferred() { let resolve!: () => void; const promise = new Promise<void>((done) => resolve = done); return { promise, resolve } }
async function harness(options: { restore?: () => Promise<void>; runtimeFailure?: boolean; toast?: () => Promise<void>; disabled?: boolean; figure?: (event: IcmV2ContextEvent) => number; beforeCapture?: () => Promise<void>; subagent?: boolean; nativeNotices?: boolean; snapshot?: Snapshot
    /** CP-ctx-080: Core's refresh seam on the host session, and the configured mode. */
    refreshSeam?: (input: unknown) => Promise<unknown>; mode?: "optimize" | "compact" | null } = {}) {
    const config = deepCloneConfig(defaultConfig)
    config.enabled = !options.disabled
    config.snapshots = "off"
    config.contextAwareness.modelModes = {}
    // null: no mode configured, ICM's own default (CP-ctx-089).
    if (options.mode === null) delete config.contextAwareness.mode
    else config.contextAwareness.mode = options.mode ?? "optimize"
    config.contextAwareness.disabledAgents = ["excluded-worker"]
    config.tools.settings.appliedCallPlaceholders = false
    // Core supplies parentage to owns (Q-AS); the subagent option is the same immutable fact for preRender's lookup.
    const core = createFake(sessionRows((row) => row.seq <= 7), { sessionID: SESSION, snapshot: options.snapshot,
        parentID: options.subagent ? ("ses_assembly_parent" as typeof SESSION) : undefined })
    const cores = new Map<Session.ID, typeof core>([[SESSION, core]])
    const coreFor = (id: Session.ID) => { const value = cores.get(id); assert.ok(value, `known fixture session ${id}`); return value }
    let ownerInput: Parameters<typeof core.domain.register>[0] | undefined
    const trace: string[] = [], logs: string[] = [], warnings: string[] = [], revisions: number[] = []
    const log: any = { forSession: () => log, debug: (text: string) => logs.push(text), error: (text: string) => logs.push(text), warn: (text: string) => logs.push(text), info() {} }
    let context!: (event: IcmV2ContextEvent) => Promise<void>
    let subscription: any
    const activation = new Activation()
    let captures = 0
    const reads = { view: 0, bodies: 0 }, faults: { view?: () => Promise<void> } = {}
    // CP-ctx-103: Core's handle for ICM's owner place, so a test can free the place while ICM's activation lives.
    let ownerPlace: { dispose(): Promise<void> } | undefined
    let synthetic = 0
    const storedWrites: Array<{ sessionID: Session.ID; id: string; seq: number; key: string; text: string }> = []
    const ctx: any = {
        context: { ...core.domain,
            view: async (...args: Parameters<typeof core.domain.view>) => {
                reads.view++
                const view = await coreFor(args[0]).domain.view(...args)
                await faults.view?.()
                return view
            },
            bodies: async (...args: Parameters<typeof core.domain.bodies>) => { reads.bodies++; return coreFor(args[0]).domain.bodies(...args) },
            commit: (...args: Parameters<typeof core.domain.commit>) => coreFor(args[0]).domain.commit(...args),
            readings: (...args: Parameters<typeof core.domain.readings>) => coreFor(args[0]).domain.readings(...args),
            register: async (input: any) => {
            trace.push("register")
            assert.deepEqual(trace, ["register"], "CP §2.3: capability precedes native registrations")
            for (const hook of ["preRender", "project", "floor", "prepared", "lifecycle"])
                assert.equal(typeof input.hooks[hook], "function", `the ${hook} callback frame already exists`)
            const owner = await core.domain.register(input)
            ownerPlace = owner
            ownerInput = input
            return { ...owner, dispose: async () => { trace.push("dispose-owner"); await owner.dispose() } }
        } },
        session: {
            ...(options.refreshSeam ? { refreshInstructions: options.refreshSeam } : {}),
            hook: async (name: string, cb: typeof context) => { assert.equal(name, "context"); trace.push("context"); context = cb; return { dispose: async () => { trace.push("dispose-context") } } },
            synthetic: async (input: any) => {
                synthetic++
                if (!options.nativeNotices) return { id: "msg_waiting" }
                const target = coreFor(input.sessionID), id = `msg_f3_notice_${synthetic}`, seq = target.drive.snapshot().clock + 1
                target.drive.append({ seq, message: decodeRow({ id, type: "synthetic", text: input.text,
                    metadata: input.metadata, time: { created: seq } }) })
                storedWrites.push({ sessionID: input.sessionID, id, seq, key: input.metadata.stored_notice.key, text: input.text })
                return { id, kind: "stored" }
            },
        },
        model: { transform: async (cb: (editor: any) => void) => { trace.push("model"); cb({ list: () => [], update() {} }); return { dispose: async () => { trace.push("dispose-model") } } } },
        event: { subscribe: (input: any) => { trace.push("events"); subscription = input; return (async function* () { await new Promise<void>((done) => input.signal.addEventListener("abort", () => { trace.push("abort-events"); done() }, { once: true })) })() } },
    }
    const services = () => ({
        reader: { restore: async () => { await options.restore?.() }, operationsSurvive: async (_id: string, ops: readonly unknown[]) => ops.map(() => true) },
        accounting: { project: async (input: any) => { revisions.push(input.revision); return { figure: 1000, overTrigger: false } }, floor: async () => ({}), prepared: async (input: any) => { revisions.push(input.revision) } },
        select: recordTestPolicy.select, restored: () => {}, queueDropped: () => {},
        reconcile: async (_event: IcmV2ContextEvent, _facts: any, entry: IcmV2OwnerSession, observed: { isNewTurn: boolean }) => {
            await options.beforeCapture?.()
            captures++
            const policy = entry.policy!
            policy.modelContextLimit = 1_000_000
            policy.contextAwareness.usableCapacity = 1_000_000
            const figure = options.figure?.(_event) ?? 1000
            setContextCount(policy, { count: figure, usagePct: figure / 10_000, provenance: "measured", basis: { kind: "establish", removalGuard: null } })
            reconcileIcmV2Phases(policy, config, log, { ...observed, freezeOrdinaryDecisions: false, resetsAccumulation: false })
            return { messages: [], accumulationAnchor: accumulationAnchorFor(policy, figure) }
        },
    })
    const setup = () => assembleIcmV2Driver(ctx, activation, { config, logger: log as Logger, services,
        isSubagent: async () => !!options.subagent,
        toast: async (body) => { warnings.push(body.message); await options.toast?.() },
        loadRuntime: options.runtimeFailure ? async () => { trace.push("runtime-failed"); throw new Error("runtime failure") } : async () => {
            trace.push("runtime")
            return (await import("../lib/host/v2/capability")).loadContextRuntime()
        },
    })
    const makeEvent = (id: string): IcmV2ContextEvent => ({ ...facts(), assistantMessageID: id as any,
        tools: { prune: { description: "fixture", input: {} }, "execute-management": { description: "fixture", input: {} } },
        system: [{ type: "text", text: "original" }], messages: [], tail: [], notices: { requestOnly: "allow", source: "user" } })
    return { setup, core, trace, logs, warnings, activation, context: (event: IcmV2ContextEvent) => context(event), makeEvent,
        captures: () => captures, subscription: () => subscription, hasContext: () => typeof context === "function", revisions,
        reads, faults, synthetic: () => synthetic, storedWrites,
        releaseOwnerPlace: async () => { await ownerPlace?.dispose() },
        async fork(sessionID: Session.ID, through: number) {
            assert.ok(ownerInput)
            const copied = core.drive.fork({ sessionID, through, eventID: `evt_${sessionID}` })
            const child = createFake([], { sessionID, snapshot: copied.snapshot })
            cores.set(sessionID, child)
            const registration = await child.domain.register(ownerInput)
            return { core: child, event: copied.event, dispose: () => registration.dispose() }
        } }
}

test("P2 admission: plain warm decline is quiet before cached system capture; one authority refresh then no reads", async () => {
    const h = await harness({ subagent: true }), runtime = (await h.setup())!
    try {
        await h.core.drive.enroll(facts())
        await runtime.owner.registration.hooks.preRender(facts())
        const managed = h.makeEvent("msg_plain_owned")
        await h.context(managed)
        assert.equal(managed.system.length, 2, "owned positive really contributes the ICM system part")
        const old = runtime.owner.sessions.get(SESSION)!, captures = h.captures(), notices = h.synthetic()
        assert.equal(old.policy!.contextAwareness.managementPhaseActive, false)
        assert.equal(old.policy!.stagedOps.length, 0)
        const declined = { ...facts(), agent: "excluded-worker" as any }
        await h.core.drive.preRender(declined) // real owns=false handover; no ICM preRender
        assert.equal(h.core.drive.status().mode, "native")
        assert.equal(runtime.owner.sessions.get(SESSION), old, "plain path has not hit a rejected writer")
        const before = h.core.drive.snapshot(), io = { ...h.reads }
        const native = { ...h.makeEvent("msg_plain_owned"), agent: declined.agent } // strongest cached-row path
        const original = JSON.stringify(native)
        await h.context(native)
        assert.equal(JSON.stringify(native), original, "no new system, notice, tail, label or control contribution")
        assert.equal(h.captures(), captures)
        assert.equal(h.synthetic(), notices)
        assert.equal(old.policy, null)
        assert.equal(runtime.owner.sessions.has(SESSION), false)
        assert.deepEqual(h.core.drive.snapshot(), before, "parking is local, never a Core write")
        assert.deepEqual({ view: h.reads.view - io.view, bodies: h.reads.bodies - io.bodies }, { view: 1, bodies: 1 },
            "one exceptional authority refresh: metadata plus marked compaction headers")
        const parkedIO = { ...h.reads }, later = { ...h.makeEvent("msg_plain_later"), agent: declined.agent }
        const laterOriginal = JSON.stringify(later)
        await h.context(later)
        assert.equal(JSON.stringify(later), laterOriginal)
        assert.deepEqual(h.reads, parkedIO, "a parked lifetime does not poll")
        assert.equal(h.captures(), captures)
    } finally { await runtime.dispose() }
})

test("CP-103 M5: an unpaired warm hook contributes nothing to a session another owner took over, and parks", async () => {
    for (const arm of ["owned", "taken-over"] as const) {
        const h = await harness(), runtime = (await h.setup())!
        try {
            await h.core.drive.enroll(facts())
            await runtime.owner.registration.hooks.preRender(facts())
            const managed = h.makeEvent("msg_m5_owned")
            await h.context(managed)
            assert.equal(managed.system.length, 2, "owned positive really contributes the ICM system part")
            const old = runtime.owner.sessions.get(SESSION)!, captures = h.captures()
            if (arm === "owned") {
                // Control: an unpaired request in a session ICM still owns reaches the warm entry and contributes.
                const unpaired = h.makeEvent("msg_m5_unpaired_owned")
                await h.context(unpaired)
                assert.equal(unpaired.system.length, 2, "control: the unpaired warm path contributes")
                assert.equal(runtime.owner.sessions.get(SESSION), old)
                continue
            }
            // ICM hands over and leaves this project's owner place, as when it is removed where the session is
            // served next; its activation here keeps the warm entry. Another owner takes the session over through
            // the fake's own driver (CP-ocp-097 §17.54): its enrollment follows the mark, so the handover check passes.
            assert.ok(await h.core.drive.handover({}, facts()), "Core handed the session over")
            await h.releaseOwnerPlace()
            const z = await h.core.asOwner("fixture-z").register({ owner: "fixture-z", api: 1, owns: () => true,
                hooks: { preRender: async () => {}, project: async () => ({ figure: 0, overTrigger: false }),
                    floor: async () => ({}), prepared: async () => {}, lifecycle: async () => {} } } as any)
            assert.equal(await h.core.drive.enroll(facts()), true, "the other owner takes the session over")
            const taken = await h.core.domain.view(SESSION, { presented: false })
            assert.equal(taken.owner, "fixture-z")
            assert.ok(typeof (taken as any).tenureStart === "number" && taken.enrolledSeq === (taken as any).tenureStart)
            const before = h.core.drive.snapshot(), io = { ...h.reads }
            const foreign = h.makeEvent("msg_m5_taken_over"), original = JSON.stringify(foreign)
            await h.context(foreign)
            assert.equal(JSON.stringify(foreign), original, "no system, notice, tail, label or control contribution")
            assert.equal(h.captures(), captures)
            assert.equal(old.policy, null, "the earlier tenure's entry is parked")
            assert.equal(runtime.owner.sessions.has(SESSION), false)
            assert.deepEqual(h.core.drive.snapshot(), before, "parking is local, never a Core write")
            assert.deepEqual({ view: h.reads.view - io.view, bodies: h.reads.bodies - io.bodies }, { view: 1, bodies: 0 },
                "one metadata read; the owner answers before any mark read")
            await z.dispose()
        } finally { await runtime.dispose() }
    }
})

test("CP-103 review F1: an aged preparation receipt is re-admitted against Core before it pairs", async () => {
    // Trust 0 stands for the time an interrupted request's receipt waits before another owner's takeover elsewhere.
    setContextReceiptTrustForTests(0)
    try {
        const minimal = (core: Awaited<ReturnType<typeof harness>>["core"], owner: string) =>
            core.asOwner(owner).register({ owner, api: 1, owns: () => true,
                hooks: { preRender: async () => {}, project: async () => ({ figure: 0, overTrigger: false }),
                    floor: async () => ({}), prepared: async () => {}, lifecycle: async () => {} } } as any)
        for (const arm of ["owned", "taken-over", "retaken elsewhere"] as const) {
            const h = await harness(), runtime = (await h.setup())!
            let z: { dispose(): Promise<void> } | undefined
            try {
                await h.core.drive.enroll(facts())
                await runtime.owner.registration.hooks.preRender(facts())
                await h.context(h.makeEvent("msg_f1_first"))
                // An interrupted request: its preRender ran; its context event never came.
                await runtime.owner.registration.hooks.preRender(facts())
                if (arm === "retaken elsewhere") {
                    // This harness's stub services keep no accounting; a production entry carries the tenure its
                    // lifetime began in from its first preparation (accounting-facts.ts refreshAccountingFacts, R5).
                    const entry = runtime.owner.sessions.get(SESSION)!, view = await h.core.domain.view(SESSION, { presented: false })
                    entry.accounting = { ...(entry.accounting ?? {}), enrolledSeq: view.enrolledSeq,
                        lifetimeTenure: tenureStartOf(view) } as any
                }
                if (arm !== "owned") {
                    assert.ok(await h.core.drive.handover({}, facts()), "Core handed the session over")
                    await h.releaseOwnerPlace()
                    z = await minimal(h.core, "fixture-z")
                    assert.equal(await h.core.drive.enroll(facts()), true, "the other owner takes the session over")
                }
                if (arm === "retaken elsewhere") {
                    // ICM takes the session back in another project: owner `icm` again, in a new tenure.
                    assert.ok(await h.core.drive.handover({}, facts()))
                    await z!.dispose()
                    z = await minimal(h.core, "icm")
                    assert.equal(await h.core.drive.enroll(facts()), true)
                    assert.equal((await h.core.domain.view(SESSION, { presented: false })).owner, "icm")
                }
                const io = { ...h.reads }, event = h.makeEvent("msg_f1_next"), original = JSON.stringify(event)
                await h.context(event) // no ICM preRender for this request
                if (arm === "owned") {
                    assert.equal(event.system.length, 2, "Core still agrees: the aged receipt pairs and ICM contributes")
                    assert.ok(runtime.owner.sessions.has(SESSION))
                    assert.equal(h.reads.view - io.view, 1, "one admission read")
                } else {
                    assert.equal(JSON.stringify(event), original, "no contribution to the other owner's request")
                    assert.equal(runtime.owner.sessions.has(SESSION), false, "the stale entry is set aside")
                }
            } finally { await z?.dispose(); await runtime.dispose() }
        }
    } finally { setContextReceiptTrustForTests() }
})

test("CP-103 review r3 R-A: an aged receipt waits for its own cold preparation, as a fresh one does", async () => {
    for (const trust of [undefined, 0] as const) {
        // undefined: the ordinary 30 s window (control); 0: every receipt is aged.
        setContextReceiptTrustForTests(trust)
        try {
            const held = deferred()
            const h = await harness({ restore: () => held.promise }), runtime = (await h.setup())!
            try {
                await h.core.drive.enroll(facts())
                const preparing = runtime.owner.registration.hooks.preRender(facts()) // cold: its restore is held
                await new Promise((done) => setTimeout(done, 10))
                assert.equal(runtime.owner.sessions.get(SESSION)?.policy ?? undefined, undefined, "the entry is not yet published")
                const event = h.makeEvent("msg_ra_cold")
                const contributing = h.context(event)
                await new Promise((done) => setTimeout(done, 10))
                held.resolve()
                await preparing
                await contributing
                assert.equal(event.system.length, 2, `trust ${trust ?? "default"}: the receipt waits and ICM contributes`)
            } finally { held.resolve(); await runtime.dispose() }
        } finally { setContextReceiptTrustForTests() }
    }
})

test("P2 admission: paired owned retries cost no admission read and preserve the row clock", async () => {
    const h = await harness(), runtime = (await h.setup())!
    try {
        await h.core.drive.enroll(facts())
        const preparation = facts()
        for (let attempt = 0; attempt < 2; attempt++) {
            await runtime.owner.registration.hooks.preRender(preparation) // even the same facts object can be re-entered
            const io = { ...h.reads }, event = h.makeEvent("msg_paired_retry")
            await h.context(event)
            assert.equal(event.system.length, 2)
            assert.deepEqual(h.reads, io)
        }
        assert.equal(h.captures(), 1, "a preparation receipt is not another policy tick")
    } finally { await runtime.dispose() }
})

test("P2 admission: an unused aborted preparation is not a receipt for the newly declined agent", async () => {
    const h = await harness({ subagent: true }), runtime = (await h.setup())!
    try {
        await h.core.drive.enroll(facts())
        await runtime.owner.registration.hooks.preRender(facts())
        await h.context(h.makeEvent("msg_before_abort"))
        await runtime.owner.registration.hooks.preRender(facts()) // next load aborted before its context hook
        const declined = { ...facts(), agent: "excluded-worker" as any }
        await h.core.drive.preRender(declined)
        const native = { ...h.makeEvent("msg_after_abort"), agent: declined.agent }, original = JSON.stringify(native)
        await h.context(native)
        assert.equal(JSON.stringify(native), original)
        assert.equal(runtime.owner.sessions.has(SESSION), false)
    } finally { await runtime.dispose() }
})

test("P2 admission: never-owned decline and removed activation contribute nothing with zero reads", async () => {
    const h = await harness({ subagent: true }), runtime = (await h.setup())!
    try {
        const declined = { ...facts(), agent: "excluded-worker" as any }
        await h.core.drive.preRender(declined)
        assert.equal(h.core.drive.status().mode, "native")
        const io = { ...h.reads }, event = { ...h.makeEvent("msg_never_owned"), agent: declined.agent }
        const original = JSON.stringify(event), before = h.core.drive.snapshot()
        await h.context(event)
        assert.equal(JSON.stringify(event), original)
        assert.deepEqual(h.reads, io)
        assert.deepEqual(h.core.drive.snapshot(), before)
        assert.equal(h.captures(), 0)
        assert.equal(h.synthetic(), 0)
    } finally { await runtime.dispose() }
    // Core's project -icm handling removes the activation; it is not an ICM config parser.
    const removed = await harness(), active = (await removed.setup())!
    await removed.core.drive.enroll(facts())
    await active.owner.registration.hooks.preRender(facts())
    await removed.context(removed.makeEvent("msg_before_removal"))
    await active.dispose()
    await removed.core.drive.handover({}, facts())
    const event = removed.makeEvent("msg_project_removed"), original = JSON.stringify(event), io = { ...removed.reads }
    await removed.context(event)
    assert.equal(JSON.stringify(event), original)
    assert.deepEqual(removed.reads, io)
})

test("P2 admission: a consumed failed-cold receipt cannot supply another fallback without preparation", async () => {
    const h = await harness({ restore: async () => { throw new Error("owned cold read failed") } }), runtime = (await h.setup())!
    try {
        await h.core.drive.enroll(facts())
        await assert.rejects(Promise.resolve(runtime.owner.registration.hooks.preRender(facts())), /owned cold read failed/)
        const owned = h.makeEvent("msg_failed_owned")
        await h.context(owned)
        assert.equal(owned.system.length, 2, "known-system fallback remains valid for its owned preparation")
        await h.core.drive.handover({}, facts())
        const native = h.makeEvent("msg_failed_native"), original = JSON.stringify(native), io = { ...h.reads }
        await h.context(native)
        assert.equal(JSON.stringify(native), original)
        assert.deepEqual(h.reads, io)
        assert.equal(h.captures(), 0)
    } finally { await runtime.dispose() }
})

test("P2 admission: a late native authority result cannot revoke the returned lifetime", async () => {
    const h = await harness({ subagent: true }), runtime = (await h.setup())!
    const entered = deferred(), release = deferred()
    let pending: Promise<void> | undefined
    try {
        await h.core.drive.enroll(facts())
        await runtime.owner.registration.hooks.preRender(facts())
        await h.context(h.makeEvent("msg_race_owned"))
        const old = runtime.owner.sessions.get(SESSION)!
        const declined = { ...facts(), agent: "excluded-worker" as any }
        await h.core.drive.preRender(declined)
        h.faults.view = async () => { h.faults.view = undefined; entered.resolve(); await release.promise }
        const native = { ...h.makeEvent("msg_race_native"), agent: declined.agent }
        const expected = JSON.stringify(native)
        pending = h.context(native)
        await entered.promise
        const view = await h.core.domain.view(SESSION, { presented: false })
        const refused = await runtime.owner.context.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [] })
        assert.ok(!refused.ok && refused.rejected.some((r) => r.code === "handed-over"))
        assert.equal(old.policy, null, "another real handed-over refusal parks the predecessor")
        assert.equal(await h.core.drive.returned(), true)
        const returned = await h.core.domain.view(SESSION, { presented: false })
        await runtime.owner.registration.hooks.preRender({ ...facts(), revision: returned.revision })
        const successor = runtime.owner.sessions.get(SESSION)!
        assert.ok(successor && successor !== old)
        release.resolve()
        await pending
        assert.equal(JSON.stringify(native), expected)
        assert.equal(runtime.owner.sessions.get(SESSION), successor)
        assert.ok(successor.policy, "the captured refusal cannot borrow the new policy identity")
        const event = h.makeEvent("msg_race_returned")
        await h.context(event)
        assert.equal(event.system.length, 2)
        assert.equal(successor.policy!.contextAwareness.managementPhaseActive, false)
        assert.equal(successor.policy!.stagedOps.length, 0)
    } finally { release.resolve(); await pending?.catch(() => {}); await runtime.dispose() }
})

test("M2b assembly: complete callback frame precedes one handshake; native hooks follow runtime and context identity stays stable", async () => {
    const h = await harness()
    let runtime!: NonNullable<Awaited<ReturnType<typeof h.setup>>>
    await assert.doesNotReject(async () => { runtime = (await h.setup())! })
    // R12: no bus subscription; the session.moved one only logged and v1 has no handler.
    assert.deepEqual(h.trace, ["register", "runtime", "context", "model"])
    assert.equal(h.subscription(), undefined)
    await h.core.drive.enroll(facts())
    await runtime.owner.registration.hooks.preRender(facts())
    const entry = runtime.owner.sessions.get(SESSION)!
    const requestContext = entry.policy!.requestContext
    const event = h.makeEvent("msg_first")
    const original = event.system[0]
    await h.context(event)
    assert.equal(entry.policy!.requestContext, requestContext)
    assert.equal(event.system[0], original)
    assert.equal(event.system.length, 2)
    await h.context(h.makeEvent("msg_first"))
    assert.equal(h.captures(), 1)
    await h.context(h.makeEvent("msg_second"))
    assert.equal(h.captures(), 2)
    assert.equal(entry.policy!.requestContext, requestContext)
    let appliedDisposed = 0
    const disposeApplied = runtime.appliedCalls.dispose
    runtime.appliedCalls.dispose = () => { appliedDisposed++; disposeApplied() }
    const disposal = runtime.dispose()
    assert.ok(runtime.dispose() === disposal)
    await disposal
    assert.equal(runtime.owner.sessions.size, 0)
    // R12: the log-only session.moved subscription is gone, so disposal has no event stream to abort.
    assert.ok(!h.trace.includes("events") && !h.trace.includes("abort-events"))
    await h.context(h.makeEvent("msg_closed"))
    assert.equal(h.captures(), 2)
    await runtime.dispose()
    assert.equal(h.trace.filter((item) => item === "dispose-context").length, 1)
    assert.equal(appliedDisposed, 1)
})

test("R77 assembly: measurement and lifetime capture precede the CP077 queue wait", async () => {
    const h = await harness()
    const runtime = (await h.setup())!
    await h.core.drive.enroll(facts())
    await runtime.owner.registration.hooks.preRender(facts())
    const entered = deferred(), release = deferred()
    const prepareRestore = runtime.appliedCalls.prepareRestore
    let captures = 0
    runtime.appliedCalls.prepareRestore = (...args) => { captures++; return prepareRestore(...args) }
    runtime.appliedCalls.afterRestore = async () => { entered.resolve(); await release.promise }
    const first = runtime.owner.registration.hooks.preRender(facts())
    await entered.promise
    const second = runtime.owner.registration.hooks.preRender(facts())
    try {
        await new Promise<void>((done) => setImmediate(done))
        assert.equal(captures, 2, "start/lifetime must be captured before waiting behind earlier optional work")
    } finally { release.resolve(); await Promise.all([first, second]); await runtime.dispose() }
})

test("M2b assembly: a cold wait joins initialization; a rejected cold receipt still supplies known system text", async () => {
    const reached = deferred(), release = deferred()
    const h = await harness({ restore: async () => { reached.resolve(); await release.promise } })
    const runtime = (await h.setup())!
    await h.core.drive.enroll(facts())
    const cold = Promise.resolve(runtime.owner.registration.hooks.preRender(facts()))
    await reached.promise
    const event = h.makeEvent("msg_cold")
    const context = h.context(event)
    await Promise.resolve()
    assert.equal(h.captures(), 0)
    release.resolve()
    await Promise.all([cold, context])
    assert.equal(h.captures(), 1)
    await runtime.dispose()
    const failed = await harness({ restore: async () => { throw new Error("cold read failed") } })
    const other = (await failed.setup())!
    await failed.core.drive.enroll(facts())
    await assert.rejects(Promise.resolve(other.owner.registration.hooks.preRender(facts())), /cold read failed/)
    const fallback = failed.makeEvent("msg_fallback")
    await failed.context(fallback)
    assert.equal(failed.captures(), 0)
    assert.equal(fallback.system.length, 2)
    assert.match(fallback.system[1].type === "text" ? fallback.system[1].text : "", /context/i)
    assert.ok(failed.warnings.some((text) => text.includes("cold preparation failed")))
    await other.dispose()
})

test("CP-103 R5 (review r4 item 3): a cold preparation that finds ICM not managing adds no fallback system part", async () => {
    for (const arm of ["ordinary failure", "not managing"] as const) {
        const message = arm === "not managing" ? ICM_NOT_MANAGING : "cold read failed"
        const h = await harness({ restore: async () => { throw new Error(message) } }), runtime = (await h.setup())!
        try {
            await h.core.drive.enroll(facts())
            await assert.rejects(Promise.resolve(runtime.owner.registration.hooks.preRender(facts())))
            const event = h.makeEvent("msg_r5_cold")
            await h.context(event)
            assert.equal(event.system.length, arm === "not managing" ? 1 : 2, `${arm}: fallback only for ICM's own failure`)
            assert.equal(h.warnings.some((text) => text.includes("cold preparation failed")), arm !== "not managing", arm)
        } finally { await runtime.dispose() }
    }
})

test("CP-103 R6 (review r5 finding 4): a cold failure in a session ICM does not manage adds no fallback, whatever the error", async () => {
    for (const arm of ["owned", "handed over", "taken over"] as const) {
        const h = await harness({ restore: async () => { throw new Error("ICM v2 state codec: an unexpected saved state") } })
        const runtime = (await h.setup())!
        let z: { dispose(): Promise<void> } | undefined
        try {
            await h.core.drive.enroll(facts())
            await assert.rejects(Promise.resolve(runtime.owner.registration.hooks.preRender(facts())), /unexpected saved state/)
            if (arm !== "owned") assert.ok(await h.core.drive.handover({}, facts()), "Core handed the session over")
            if (arm === "taken over") {
                await h.releaseOwnerPlace()
                z = await h.core.asOwner("fixture-z").register({ owner: "fixture-z", api: 1, owns: () => true,
                    hooks: { preRender: async () => {}, project: async () => ({ figure: 0, overTrigger: false }),
                        floor: async () => ({}), prepared: async () => {}, lifecycle: async () => {} } } as any)
                assert.equal(await h.core.drive.enroll(facts()), true, "the other owner takes the session over")
            }
            const event = h.makeEvent("msg_r6_cold"), original = JSON.stringify(event)
            await h.context(event)
            if (arm === "owned") {
                assert.equal(event.system.length, 2, "control: ICM's own failure in a session it manages keeps the fallback")
                continue
            }
            assert.equal(JSON.stringify(event), original, `${arm}: nothing added`)
            assert.equal(h.warnings.some((text) => text.includes("cold preparation failed")), false, `${arm}: no failure warning`)
        } finally { await z?.dispose(); await runtime.dispose() }
    }
})

test("F1 assembly: activation close fences context capture already in flight", async () => {
    const entered = deferred(), release = deferred()
    const h = await harness({ beforeCapture: async () => { entered.resolve(); await release.promise } })
    const runtime = (await h.setup())!
    await h.core.drive.enroll(facts())
    await runtime.owner.registration.hooks.preRender(facts())
    const entry = runtime.owner.sessions.get(SESSION)!
    const event = h.makeEvent("msg_f1_closing"), system = [...event.system]
    const work = h.context(event)
    try {
        await entered.promise
        h.activation.close() // disposal admission, before draining already-started work
        assert.equal(runtime.owner.sessions.get(SESSION), entry)
        release.resolve()
        await work
        assert.deepEqual(event.system, system)
        assert.deepEqual(event.tail, [])
        assert.deepEqual(runtime.driver.receipts(SESSION), [])
    } finally { release.resolve(); await work.catch(() => {}); await runtime.dispose() }
})

test("F1 assembly: a late cold failure after close adds no fallback system contribution", async () => {
    const entered = deferred(), release = deferred()
    const h = await harness({ restore: async () => { entered.resolve(); await release.promise; throw new Error("cold failed after close") } })
    const runtime = (await h.setup())!
    await h.core.drive.enroll(facts())
    const cold = Promise.resolve(runtime.owner.registration.hooks.preRender(facts()))
    const observedCold = cold.catch(() => {})
    await entered.promise
    const event = h.makeEvent("msg_f1_cold_closing"), system = [...event.system]
    const work = h.context(event)
    try {
        // Let the existing context lane join the actual cold promise, then close.
        await new Promise<void>((resolve) => setImmediate(resolve))
        h.activation.close()
        release.resolve()
        await Promise.all([observedCold, work])
        assert.deepEqual(event.system, system)
        assert.deepEqual(event.tail, [])
        assert.equal(h.captures(), 0)
        assert.ok(!h.warnings.some((text) => text.includes("cold preparation failed")))
    } finally { release.resolve(); await Promise.allSettled([cold, work]); await runtime.dispose() }
})

test("M2b assembly: failed lazy import closes the owner before native callbacks exist and retains the original cause", async () => {
    const h = await harness({ runtimeFailure: true })
    await assert.rejects(h.setup(), /runtime failure/)
    assert.deepEqual(h.trace, ["register", "runtime-failed", "dispose-owner"])
    assert.equal(h.hasContext(), false, "a failed capability/runtime activation registered no native callback")
    assert.equal(h.activation.closed, true)
    assert.equal(h.captures(), 0)
    const disabled = await harness({ disabled: true })
    assert.equal(await disabled.setup(), undefined)
    assert.deepEqual(disabled.trace, [])
})

test("M2b assembly: operational warnings are immediate to admit and activation-owned to drain", async () => {
    const toast = deferred()
    const h = await harness({ toast: () => toast.promise, restore: async () => { throw new Error("cold") } })
    const runtime = (await h.setup())!
    await h.core.drive.enroll(facts())
    await assert.rejects(Promise.resolve(runtime.owner.registration.hooks.preRender(facts())))
    await h.context(h.makeEvent("msg_warning"))
    let closed = false
    const disposing = runtime.dispose().then(() => { closed = true })
    await Promise.resolve()
    assert.equal(closed, false)
    toast.resolve()
    await disposing
    assert.equal(closed, true)
})

test("M2b assembly: overlapping CP077 preparations serialize, lifecycle reasons and set-aside forget are wired", async () => {
    const h = await harness()
    const runtime = (await h.setup())!
    await h.core.drive.enroll(facts())
    const entered = deferred(), release = deferred()
    let active = 0, maximum = 0, calls = 0
    runtime.appliedCalls.afterRestore = async () => {
        calls++; active++; maximum = Math.max(maximum, active)
        if (calls === 1) { entered.resolve(); await release.promise }
        active--
    }
    const first = runtime.owner.registration.hooks.preRender(facts())
    await entered.promise
    const second = runtime.owner.registration.hooks.preRender(facts())
    await new Promise<void>((done) => setImmediate(done))
    assert.equal(calls, 1)
    release.resolve()
    await Promise.all([first, second])
    assert.equal(calls, 2)
    assert.equal(maximum, 1)
    const reasons: string[] = []
    const invalidate = runtime.appliedCalls.invalidate
    runtime.appliedCalls.invalidate = (id, reason) => { reasons.push(reason!); invalidate(id, reason) }
    const forget = runtime.appliedCalls.forget
    runtime.appliedCalls.forget = (id) => { reasons.push("forget"); forget(id) }
    await runtime.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    await runtime.owner.registration.hooks.lifecycle({ type: "revert", sessionID: SESSION, boundary: 1000, deletedAssistantIDs: [], droppedSyntheticIDs: [] })
    // Part 2 has no release event: the owner's set-aside is what fans out to the applied-call forget wiring.
    runtime.owner.setAside(SESSION)
    assert.deepEqual(reasons, ["reconcile", "revert", "forget"])
    assert.equal(runtime.owner.sessions.has(SESSION), false)
    await h.context(h.makeEvent("msg_released"))
    assert.equal(h.captures(), 0)
    await runtime.dispose()
})

test("M2b overrun: a late preRender commit is absent from load one and present in load two, never inferred from the receipt", async () => {
    // A controlled consumer trace, not a real-Core timeout/timing qualification. The load is
    // snapshotted while preRender is paused, then that Promise runs beyond its 50ms budget.
    const h = await harness({ figure: (event) => event.messages.some((message) =>
        Array.isArray(message.content) && message.content.some((part) => part.type === "text" && part.text === "late replacement")) ? 900_000 : 1000 })
    const runtime = (await h.setup())!
    await h.core.drive.enroll(facts())
    const entered = deferred(), release = deferred()
    runtime.appliedCalls.afterRestore = async (_facts, entry) => {
        entered.resolve(); await release.promise
        const view = await h.core.domain.view(SESSION, { presented: false })
        const target = view.rows.find((row) => row.type === "user")!.id as any
        const result = await h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "preparation" }, records: [{
            id: "late_record", kind: "replace", field: "text", target: { messageID: target }, value: "late replacement",
        }] })
        assert.equal(result.ok, true)
        if (result.ok) entry.latestViewRevision = result.revision
    }
    const start = performance.now()
    const preparation = runtime.owner.registration.hooks.preRender(facts())
    await entered.promise
    const loaded = await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const target = loaded.rows.find((row) => row.type === "user")!.id as any
    const old = (await h.core.domain.bodies(SESSION, [target], { presented: true, boundary: "latest" }))[0] as any
    const event = h.makeEvent("msg_old_load")
    event.messages = [{ id: target, role: "user", content: [{ type: "text", text: old.text }] }]
    runtime.owner.sessions.get(SESSION)!.policy!.contextAwareness.activated = true
    const context = h.context(event)
    await new Promise((done) => setTimeout(done, 60))
    release.resolve()
    await Promise.all([preparation, context])
    const elapsed = performance.now() - start
    assert.ok(elapsed > 50)
    assert.ok(!h.logs.some((line) => /budget/i.test(line)), "Core, not ICM, reports an overrun")
    const entry = runtime.owner.sessions.get(SESSION)!
    assert.ok(entry.latestViewRevision! > loaded.revision)
    assert.equal(entry.policy!.contextAwareness.lastTokenCount, 1000)
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, false)
    assert.ok(event.tail!.some((message) => JSON.stringify(message.content).includes("WORK PHASE")))
    assert.ok(!event.tail!.some((message) => JSON.stringify(message.content).includes("MANAGEMENT PHASE")))
    const request: any = { system: event.system, messages: [...event.messages, ...event.tail!], tools: [] }
    await runtime.owner.registration.hooks.project({ ...facts(), assistantMessageID: event.assistantMessageID!, attempt: 0,
        revision: loaded.revision, request, sources: new Map([[event.messages[0], { row: target }]]) })
    await runtime.owner.registration.hooks.prepared({ sessionID: SESSION, assistantMessageID: event.assistantMessageID!, attempt: 0,
        revision: loaded.revision, request, boundary: facts().model, population: loaded.population!, intervals: [] })
    assert.deepEqual(h.revisions, [loaded.revision, loaded.revision])
    runtime.appliedCalls.afterRestore = async () => {}
    const fresh = await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
    await runtime.owner.registration.hooks.preRender({ ...facts(), revision: fresh.revision })
    const next = h.makeEvent("msg_new_load")
    const body = (await h.core.domain.bodies(SESSION, [target], { presented: true, boundary: "latest" }))[0] as any
    assert.equal(body.text, "late replacement")
    next.messages = [{ id: target, role: "user", content: [{ type: "text", text: body.text }] }]
    await h.context(next)
    assert.equal(entry.policy!.contextAwareness.lastTokenCount, 900_000)
    assert.ok(next.tail!.some((message) => JSON.stringify(message.content).includes("MANAGEMENT PHASE")))
    await runtime.dispose()
})

test("M2b assembly: context order survives a rejected predecessor and does not admit or run new work after close", async () => {
    const h = await harness()
    const runtime = (await h.setup())!
    await h.core.drive.enroll(facts())
    await runtime.owner.registration.hooks.preRender(facts())
    const entered = deferred(), release = deferred()
    const context = runtime.driver.context
    let calls = 0
    runtime.driver.context = async (event) => {
        calls++
        if (calls === 1) { entered.resolve(); await release.promise; throw new Error("abandoned context") }
        await context(event)
    }
    const first = h.context(h.makeEvent("msg_failed"))
    const rejection = assert.rejects(first, /abandoned context/)
    await entered.promise
    const second = h.context(h.makeEvent("msg_successor"))
    await new Promise<void>((done) => setImmediate(done))
    assert.equal(calls, 1)
    release.resolve()
    await rejection
    await assert.doesNotReject(second)
    assert.equal(calls, 2)
    runtime.driver.context = context
    h.activation.close()
    let admissions = 0
    const track = h.activation.track.bind(h.activation)
    h.activation.track = (job) => { admissions++; return track(job) }
    await h.context(h.makeEvent("msg_closed"))
    assert.equal(admissions, 0)
    await runtime.dispose()

    const reached = deferred(), resume = deferred()
    const queued = await harness({ beforeCapture: async () => { reached.resolve(); await resume.promise } })
    const live = (await queued.setup())!
    await queued.core.drive.enroll(facts())
    await live.owner.registration.hooks.preRender(facts())
    const admitted = queued.makeEvent("msg_admitted"), waiting = queued.makeEvent("msg_queued")
    const originalAdmitted = [...admitted.system], originalWaiting = [...waiting.system]
    const a = queued.context(admitted)
    await reached.promise
    const b = queued.context(waiting)
    queued.activation.close()
    resume.resolve()
    await Promise.all([a, b])
    assert.equal(queued.captures(), 1, "the actual driver does not capture the queued row after close")
    assert.deepEqual(admitted.system, originalAdmitted)
    assert.deepEqual(waiting.system, originalWaiting)
    assert.deepEqual(admitted.tail, [])
    assert.deepEqual(waiting.tail, [])
    assert.deepEqual(live.driver.receipts(SESSION), [], "neither closed continuation publishes a notice")
    await live.dispose()
})

test("M2b assembly: queued CP077 work ignores an entry removed while its predecessor is pending", async () => {
    const h = await harness()
    const runtime = (await h.setup())!
    await h.core.drive.enroll(facts())
    const entered = deferred(), release = deferred()
    let calls = 0
    runtime.appliedCalls.afterRestore = async () => { calls++; entered.resolve(); await release.promise }
    const first = runtime.owner.registration.hooks.preRender(facts())
    await entered.promise
    // Exercise the late CP-077 queue with its captured entry. A whole new owner
    // preparation is now allowed to cold-restore a replacement after early work.
    const current = facts()
    runtime.driver.observeFacts(current)
    const second = runtime.driver.hooks.preRender(current)
    await new Promise<void>((done) => setImmediate(done))
    runtime.owner.sessions.delete(SESSION)
    release.resolve()
    await Promise.all([first, second])
    assert.equal(calls, 1)
    await runtime.dispose()
})

test("Q-AJ2 assembly: Core's waiting-drop field reaches the driver and survives the warm lifecycle history refresh", async () => {
    const h = await harness()
    const runtime = (await h.setup())!
    await h.core.drive.enroll(facts())
    await runtime.owner.registration.hooks.preRender(facts())
    const entry = runtime.owner.sessions.get(SESSION)!
    entry.policy!.contextAwareness.managementPhaseActive = true
    entry.policy!.contextAwareness.activated = true
    const event = h.makeEvent("msg_waiting_root")
    Object.assign(event, { notices: { requestOnly: "refuse", source: "user" } })
    await h.context(event)
    const receipt = runtime.driver.receipts(SESSION)[0]
    assert.ok(receipt)
    rememberNoticeKey(entry.policy!, "reset", "prep:msg_waiting_root", "msg_waiting_root")
    entry.policy!.resetNoticeShown = true
    const next = { ...entry.ownerState, resetNoticeShown: true }
    const view = await h.core.domain.view(SESSION, { presented: false })
    const accepted = await h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "preparation" }, records: [], state: encodeIcmV2State(next) })
    assert.equal(accepted.ok, true)
    if (accepted.ok) { entry.ownerState = next; entry.latestViewRevision = accepted.revision }
    await h.core.drive.revert(8, [{ id: receipt.id as any, type: "synthetic", enqueuedSeq: 8 }])
    assert.equal(entry.policy!.resetNoticeShown, false)
    assert.equal(entry.policy!.noticeDelivery.successfulKeys.reset, undefined)
    assert.equal(runtime.driver.receipts(SESSION).some((item) => item.id === receipt.id), false)
    await runtime.dispose()
})

test("M2b stored seq assembly: history metadata records the actual row, survivor stays consumed and inclusive revert rearms", async () => {
    const h = await harness()
    const runtime = (await h.setup())!
    await h.core.drive.enroll(facts())
    await runtime.owner.registration.hooks.preRender(facts())
    const entry = runtime.owner.sessions.get(SESSION)!
    entry.policy!.contextAwareness.managementPhaseActive = true
    entry.policy!.contextAwareness.activated = true
    const first = h.makeEvent("msg_seq_root")
    Object.assign(first, { notices: { requestOnly: "refuse", source: "user" } })
    await h.context(first)
    const receipt = runtime.driver.receipts(SESSION)[0]
    rememberNoticeKey(entry.policy!, "reset", "prep:msg_seq_root", "msg_seq_root")
    entry.policy!.resetNoticeShown = true
    // Revisions share the durable clock with rows, so the stored row's seq is whatever the clock allows next.
    const noticeSeq = h.core.drive.snapshot().clock + 1
    h.core.drive.append({ seq: noticeSeq, message: decodeRow({ id: receipt.id, type: "synthetic", text: "notice",
        metadata: { stored_notice: { producer: "icm", key: "prep:msg_seq_root", kind: "event" } }, time: { created: noticeSeq } }) })
    const next = h.makeEvent("msg_seq_observed")
    Object.assign(next, { notices: first.notices })
    next.messages = [{ id: receipt.id, role: "user", content: [{ type: "text", text: "notice" }] }]
    await h.context(next)
    // O1: the stored row is recorded, not its seq; revert reads its presence after Core's deletion.
    assert.deepEqual(runtime.driver.receipts(SESSION).find((item) => item.id === receipt.id),
        { id: receipt.id, kind: "stored", rowSeen: true })
    assert.equal(entry.policy!.noticeDelivery.management?.firstResponseID, null, "raw history is not model first sight")
    await h.core.drive.revert(noticeSeq + 1)
    assert.equal(entry.policy!.resetNoticeShown, true)
    assert.ok(runtime.driver.receipts(SESSION).some((item) => item.id === receipt.id))
    await h.core.drive.revert(noticeSeq)
    assert.equal(entry.policy!.resetNoticeShown, false)
    assert.equal(entry.policy!.noticeDelivery.successfulKeys.reset, undefined)
    assert.equal(runtime.driver.receipts(SESSION).some((item) => item.id === receipt.id), false)
    await runtime.dispose()
})

test("M2b stored seq assembly: a cold revert rearms the normalized K-8 latch after the controller publishes", async () => {
    const h = await harness()
    const runtime = (await h.setup())!
    await h.core.drive.enroll(facts())
    await runtime.owner.registration.hooks.preRender(facts())
    const entry = runtime.owner.sessions.get(SESSION)!
    const current = await h.core.domain.view(SESSION, { presented: false })
    const saved = await h.core.domain.commit(SESSION, { base: current.revision, author: { kind: "preparation" }, records: [],
        state: encodeIcmV2State({ ...entry.ownerState, resetNoticeShown: true }) })
    assert.equal(saved.ok, true)
    runtime.owner.sessions.delete(SESSION) // a different process has no receipt registry
    await h.core.drive.revert(1000)
    const restored = runtime.owner.sessions.get(SESSION)!
    assert.equal(restored.ownerState.resetNoticeShown, true, "normalized durable history is still the held CAS state")
    assert.equal(restored.policy!.resetNoticeShown, false, "the unknown receipt rearms only the live cadence")
    assert.equal(restored.policy!.persistPending, true)
    assert.deepEqual(runtime.driver.receipts(SESSION), [])
    await runtime.dispose()
})

async function warmResetNoticeParent(restore?: () => Promise<void>) {
    const h = await harness({ nativeNotices: true, figure: () => 950000, restore })
    const runtime = (await h.setup())!
    try {
        await h.core.drive.enroll(facts())
        await h.core.drive.preRender(facts())
        const parent = runtime.owner.sessions.get(SESSION)!
        const view = await h.core.domain.view(SESSION, { presented: false })
        // Controlled durable prior-capacity history. The availability notice, latch, key,
        // stored receipt, fork pairs and subsequent cadence all come from their REAL producers.
        assert.equal((await h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [],
            state: encodeIcmV2State({ ...parent.ownerState, activated: true, capacityManagementOccurred: true }) })).ok, true)
        await h.core.drive.lifecycle({ type: "reconcile", sessionID: SESSION })
        await h.core.drive.preRender(facts())
        const event = h.makeEvent("msg_f3_parent")
        Object.assign(event, { notices: { requestOnly: "refuse", source: "user" } })
        await h.context(event)
        const notice = h.storedWrites.find((write) => write.sessionID === SESSION && write.text.includes("IN-SESSION RESET AVAILABLE"))
        assert.ok(notice, "actual assembly/driver composed and stored the warm parent's reset availability")
        assert.equal(parent.policy!.noticeDelivery.successfulKeys.reset?.key, notice.key)
        assert.equal(parent.policy!.resetNoticeShown, true)
        assert.equal(decodeIcmV2State((await h.core.domain.view(SESSION, { presented: false })).state).resetNoticeShown, true,
            "the actual policy-event writer persisted its consumed latch")
        return { h, runtime, notice, event }
    } catch (error) { await runtime.dispose(); throw error }
}

async function coldForkNoticeWorld(race: boolean, copiedNotice: boolean, transition: "none" | "drop" | "handover" = "none") {
    const childID = `ses_f3_child_${race}_${copiedNotice}` as Session.ID
    let childCore: ReturnType<typeof createFake> | undefined, moved = false
    const { h, runtime, notice, event } = await warmResetNoticeParent(async () => {
        if (!race || !childCore || moved) return
        moved = true
        // An actually admitted independent operator CAS, NOT CP077 work bypassing its token.
        // The interleaving is a Core-contract scenario, not an observed Native schedule.
        const view = await childCore.domain.view(childID, { presented: false })
        const accepted = await childCore.domain.commit(childID, { base: view.revision, author: { kind: "operator" }, records: [] })
        assert.equal(accepted.ok, true)
    })
    let child: Awaited<ReturnType<typeof h.fork>> | undefined
    try {
        child = await h.fork(childID, copiedNotice ? notice.seq : notice.seq - 1)
        childCore = child.core
        const mapped = new Map(child.event.rows).get(notice.id as any)
        assert.equal(mapped !== undefined, copiedNotice, "actual typed fork pairs discriminate copied versus omitted notice")
        await child.core.drive.lifecycle(child.event) // captures the REAL warm-parent completion
        assert.equal(moved, race)
        if (race) {
            assert.equal(child.core.drive.status().status, "active", "Q-AW: one failed lifecycle callback is transient; Core still schedules reconcile")
            assert.equal(runtime.owner.sessions.has(childID), false, "the cold target was never published")
        }
        if (transition === "drop") {
            // Explicit owner-drop contract: cancellation must work even with NO published entry.
            // This is not a claim that a Native session removal is followed by resumption.
            runtime.owner.setAside(childID)
        } else if (transition === "handover") {
            const original = (await child.core.domain.view(childID, { presented: false })).enrolledSeq
            const handed = await child.core.drive.handover({}, facts(child.core.drive.snapshot().revision, childID))
            assert.ok(handed, "a real source-completed H is published")
            assert.equal(child.core.drive.status().mode, "native")
            assert.equal(await child.core.drive.returned(), true)
            assert.ok((await child.core.domain.view(childID, { presented: false })).enrolledSeq! > original!,
                "Core's ACTUAL return opens a new enrollment, not an invented epoch")
        }
        // Core itself retries a failed callback as generic reconcile before the next preRender.
        // Do not replay the fork callback or invoke its private completion to manufacture repair.
        await child.core.drive.preRender(facts(child.core.drive.snapshot().revision, childID))
        const restored = runtime.owner.sessions.get(childID)!
        assert.ok(restored?.policy)
        assert.equal(child.core.drive.status().status, "active")
        const capacity = restored.policy!.capacityManagementOccurred
        const retainedParentReceipt = mapped !== undefined && runtime.driver.receipts(childID).some((receipt) => receipt.id === mapped)
        const childEvent = h.makeEvent("msg_f3_child")
        Object.assign(childEvent, { sessionID: childID, notices: event.notices })
        await h.context(childEvent)
        const firstAvailability = h.storedWrites.some((write) => write.sessionID === childID && write.text.includes("IN-SESSION RESET AVAILABLE"))

        let survivorAvailability: boolean | undefined
        if (copiedNotice) {
            assert.ok(child.core.drive.snapshot().rows.some((row) => row.message.id === mapped))
            const before = h.storedWrites.length
            await child.core.drive.revert(notice.seq + 1) // the copied notice SURVIVES
            assert.ok(child.core.drive.snapshot().rows.some((row) => row.message.id === mapped))
            await child.core.drive.preRender(facts(child.core.drive.snapshot().revision, childID))
            const next = h.makeEvent("msg_f3_survivor")
            Object.assign(next, { sessionID: childID, notices: event.notices })
            await h.context(next)
            survivorAvailability = h.storedWrites.slice(before).some((write) => write.sessionID === childID && write.text.includes("IN-SESSION RESET AVAILABLE"))
        }
        return { behavior: { firstAvailability, survivorAvailability, writes: h.storedWrites.filter((write) => write.sessionID === childID)
            .map(({ id, key, text }) => ({ id, key, text })) }, capacity, retainedParentReceipt }
    } finally {
        await child?.dispose()
        await runtime.dispose()
    }
}

for (const copied of [false, true]) test(`M2fix F3 warm-parent fork: ${copied ? "copied" : "omitted"} notice has the same fresh-child receipt and cadence after cold retry`, async () => {
    const clean = await coldForkNoticeWorld(false, copied)
    assert.equal(clean.capacity, false, "real fork adoption clears parent-session capacity evidence")
    assert.equal(clean.behavior.firstAvailability, false, "reset availability is not inherited authority")
    if (copied) assert.equal(clean.behavior.survivorAvailability, false)
    const raced = await coldForkNoticeWorld(true, copied)
    assert.equal(raced.capacity, false)
    assert.deepEqual(raced.behavior, clean.behavior, "F3: generic reconcile must preserve the ORIGINAL warm-parent fork completion's real notice behavior")
})

for (const transition of ["drop", "handover"] as const) test(`M2fix F3 cold fork: ${transition} cancels the old completion before publication`, async () => {
    const current = await coldForkNoticeWorld(true, true, transition)
    assert.equal(current.retainedParentReceipt, false,
        "no old receipt provenance is installed after explicit drop or return to a NEW enrolled scope")
})

async function coldRevertNoticeWorld(race: boolean) {
    const warm = await warmResetNoticeParent()
    const snapshot = warm.h.core.drive.snapshot(), notice = warm.notice
    await warm.runtime.dispose()
    let moved = false
    const h = await harness({ nativeNotices: true, snapshot, figure: () => 950000, restore: async () => {
        if (!race || moved) return
        moved = true
        const view = await h.core.domain.view(SESSION, { presented: false })
        const accepted = await h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [] })
        assert.equal(accepted.ok, true, "the cold publication race uses a real admitted operator CAS")
    } })
    const runtime = (await h.setup())!
    try {
        assert.equal(runtime.owner.sessions.size, 0, "a fresh activation has no live entry or private notice receipts")
        await h.core.drive.revert(notice.seq)
        assert.ok(!h.core.drive.snapshot().rows.some((row) => row.message.id === notice.id), "Core really deleted the stored notice")
        assert.equal(moved, race)
        if (race) {
            assert.equal(h.core.drive.status().status, "active", "Q-AW: one failed lifecycle callback is transient; Core still schedules reconcile")
            assert.equal(runtime.owner.sessions.has(SESSION), false, "failed cold publication exposes no entry")
        }
        await h.core.drive.preRender(facts(h.core.drive.snapshot().revision)) // Core's actual generic-reconcile retry
        const entry = runtime.owner.sessions.get(SESSION)!
        assert.equal(entry.ownerState.capacityManagementOccurred, true, "same-session history retains its actual prior-capacity evidence")
        const event = h.makeEvent("msg_f3_cold_revert")
        Object.assign(event, { notices: { requestOnly: "refuse", source: "user" } })
        await h.context(event)
        return h.storedWrites.some((write) => write.text.includes("IN-SESSION RESET AVAILABLE"))
    } finally { await runtime.dispose() }
}

test("M2fix F3 cold revert: the original completion restores actual reset-availability cadence after generic retry", async () => {
    const clean = await coldRevertNoticeWorld(false)
    assert.equal(clean, true, "the undisturbed actual producer rearms the genuinely deleted notice")
    assert.equal(await coldRevertNoticeWorld(true), clean,
        "F3: loss of the cold completion suppresses a real operator/agent availability notice, not merely a private callback count")
})

test("CP-ctx-080 I-4: the cold-failure fallback's known system text carries the compact refresh sentence only on a seam-bearing host", async () => {
    const { CP080_SENTENCE } = await import("./cp080-prompt-fences")
    for (const seam of [true, false]) {
        const h = await harness({ mode: "compact", restore: async () => { throw new Error("cold read failed") },
            ...(seam ? { refreshSeam: async () => ({ status: "unchanged" }) } : {}) })
        const runtime = (await h.setup())!
        try {
            assert.equal(runtime.instructionRefresh !== undefined, seam, "assembly's one detection")
            await h.core.drive.enroll(facts())
            await assert.rejects(Promise.resolve(runtime.owner.registration.hooks.preRender(facts())), /cold read failed/)
            const event = { ...h.makeEvent("msg_fallback"), notices: { requestOnly: "refuse" as const, source: "user" as const } }
            await h.context(event)
            assert.equal(event.system.length, 2)
            const text = event.system[1].type === "text" ? event.system[1].text : ""
            assert.match(text, /mode-compact|Structured Context Renewal|compact/i, "fixture: the compact prompt rendered")
            assert.equal(text.includes(CP080_SENTENCE), seam)
        } finally { await runtime.dispose() }
    }
})
test("CP-ctx-089 assembly: the cold-failure prompt chooses its mode from the event's API model ID", async () => {
    const { MODE_COMPACT } = await import("../lib/prompts/_codegen/mode-compact.generated")
    const { MODE_CYCLIC } = await import("../lib/prompts/_codegen/mode-cyclic.generated")
    const promptFor = async (apiModelID: string) => {
        const failed = await harness({ mode: null, restore: async () => { throw new Error("cold read failed") } })
        const runtime = (await failed.setup())!
        // The preparation and its context event share the serving model, as Core pairs them.
        const served = { ...facts(), model: { id: "opus-5-5", providerID: "anthropic" } as ReturnType<typeof facts>["model"], apiModelID }
        await failed.core.drive.enroll(served)
        await assert.rejects(Promise.resolve(runtime.owner.registration.hooks.preRender(served)), /cold read failed/)
        const event: IcmV2ContextEvent = { ...failed.makeEvent("msg_cp089_fallback"), model: served.model, apiModelID,
            notices: { requestOnly: "refuse", source: "default" } as IcmV2ContextEvent["notices"] }
        await failed.context(event)
        await runtime.dispose()
        assert.equal(event.system.length, 2)
        return event.system[1].type === "text" ? event.system[1].text : ""
    }
    const covered = await promptFor("claude-opus-5-5")
    assert.ok(covered.includes("## Structured Context Renewal"), "a covered alias renders the compact body, whose heading is its own")
    const older = await promptFor("claude-opus-5")
    // A line of the cyclic body that the optimize body lacks. The unset default is auto (3.1.0); this
    // fixture supplies no context window, and auto runs as cyclic until one is known.
    const { MODE_OPTIMIZE } = await import("../lib/prompts/_codegen/mode-optimize.generated")
    const cyclicOnly = MODE_CYCLIC.split("\n").find((line) => line.trim().length > 40 && !MODE_OPTIMIZE.includes(line.trim()) && !MODE_COMPACT.includes(line.trim()))
    assert.ok(cyclicOnly, "the cyclic body has a line of its own")
    assert.ok(older.includes(cyclicOnly!.trim()), "an uncovered backing model with no known window gets auto's cyclic body")
    assert.ok(!older.includes("## Structured Context Renewal"))
})
