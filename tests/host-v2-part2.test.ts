import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { facts, SESSION, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { Activation } from "../lib/host/v2/activation"
import { activateIcmV2Services } from "../lib/host/v2/activation-services"
import { createIcmV2Owner } from "../lib/host/v2/owner"
import { FOUNDATION_OWNER, inactiveRegistrationReport } from "../lib/host/v2/capability"
import { createIcmV2State, decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import { readPolicyView, type PolicyBasis } from "../lib/host/v2/policy-view"
import { bindIcmV2NormalizationReader, loadIcmV2State, pendingIcmV2Normalizations } from "../lib/host/v2/loaded-state"
import { readAppliedCallAccounting } from "../lib/host/v2/applied-call-restorations"
import { createAppliedCallReconciler } from "../lib/host/v2/applied-calls"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { createIcmV2CommandServices } from "../lib/host/v2/command-services"
import { commitIcmV2State } from "../lib/host/v2/state-commit"
import type { ShellResultSpan } from "../lib/host/v2/shell-rows"
import { correctedManagementState, type AccountingDelta } from "../lib/host/v2/accounting-facts"
import {
    handoverBoundaryOf, scopeToHandover, scopeHandoverBodies, readHandoverBoundary,
    observeHandoverContext, rejectHandedOver, captureHandoverRefusal, ICM_NOT_MANAGING, commitRefusalMessage,
} from "../lib/host/v2/handover"
import { harness as createHarness, id, initialRows, request } from "./host-v2-services-fixture"
import { createA3Fixture, tool, usage } from "./host-v2-a3-phaseb-fixture"

// Expected-success operations are assertions too. A semantic refusal must be an
// assertion failure, never credited as a syntax/import/runtime mutation kill.
async function succeeds<T>(work: () => Promise<T>): Promise<T> {
    let result!: T
    await assert.doesNotReject(async () => { result = await work() })
    return result
}
async function harness(...args: Parameters<typeof createHarness>) {
    const h = await createHarness(...args)
    return { ...h, prepare: (...input: Parameters<typeof h.prepare>) => succeeds(() => h.prepare(...input)) }
}

const logger: any = { debug() {}, warn() {}, error() {}, info() {}, forSession() { return this } }
const config = () => { const value = deepCloneConfig(defaultConfig); value.snapshots = "off"; return value }
const owner = (core: ReturnType<typeof createFake>, cfg = config(), isSubagent = async (_id: typeof SESSION) => false) =>
    createIcmV2Owner({ context: core.domain }, {
        config: cfg, enrollmentReady: () => true, isSubagent,
        reader: { restore: async () => {}, operationsSurvive: async (_id, ops) => ops.map(() => true) },
        hooks: FOUNDATION_OWNER.hooks, invalidatePlaceholders() {}, queueDropped() {}, log() {},
    })

test("P2 W1: return uses cold restore, never the retained warm phase, queue or anchor", async () => {
    const h = await harness()
    try {
        await h.prepare()
        const before = h.owner.sessions.get(SESSION)!, policy = before.policy!
        policy.contextAwareness.managementPhaseActive = true
        policy.stagedOps.push({ tool: "prune", seq: 1, callIDs: ["call_read"], origins: new Map(), plannedDelta: 4, counterEpoch: "test" })
        before.ownerState.accumulationAnchor = 4321
        const handover = await h.core.drive.handover()
        assert.ok(handover)
        assert.equal(await h.core.drive.returned(), true)
        await h.prepare()
        const after = h.owner.sessions.get(SESSION)!
        assert.notEqual(after, before)
        assert.equal(before.policy, null, "the old lifetime is unavailable")
        assert.equal(after.policy!.contextAwareness.managementPhaseActive, false)
        assert.equal(after.policy!.stagedOps.length, 0)
        assert.equal(after.ownerState.accumulationAnchor, null)
        assert.equal(after.ownerState.compactionProcessedSeq, handover.boundary.seq)
        assert.ok(after.accounting!.enrolledSeq! > handover.boundary.seq)
    } finally { await h.close() }
})

test("P2 W1 control: a changed revision with unchanged enrollment keeps the warm lifetime", async () => {
    const h = await harness()
    try {
        await h.prepare(); await h.prepare()
        const before = h.owner.sessions.get(SESSION)!, policy = before.policy!, enrollment = before.accounting!.enrolledSeq
        policy.contextAwareness.managementPhaseActive = true
        const view = await h.core.domain.view(SESSION, { presented: false })
        assert.ok((await h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [],
            state: encodeIcmV2State({ ...before.ownerState, resetCount: before.ownerState.resetCount + 1 }) })).ok)
        h.clearCalls()
        await h.prepare()
        assert.equal(h.owner.sessions.get(SESSION), before)
        assert.equal(before.policy, policy)
        assert.equal(before.accounting!.enrolledSeq, enrollment)
        assert.equal(policy.contextAwareness.managementPhaseActive, true)
        assert.ok(h.calls.view > 0, "the rare full metadata gate really ran")
    } finally { await h.close() }
})

test("P2 W1 read control: equal revision adds no ordinary metadata or all-body read", async () => {
    const h = await harness()
    try {
        await h.prepare(); await h.prepare(); h.clearCalls()
        const before = h.owner.sessions.get(SESSION)
        await h.prepare()
        assert.equal(h.owner.sessions.get(SESSION), before)
        assert.equal(h.calls.view, 0)
        assert.equal(h.calls.allBodies, 0)
    } finally { await h.close() }
})

test("P2 W1 cold join: a slow rare refresh is joined before context can use the old slot", async () => {
    let release!: () => void, entered!: () => void, hold = false, held = false
    const gate = new Promise<void>((resolve) => { entered = resolve })
    const barrier = new Promise<void>((resolve) => { release = resolve })
    const h = await harness(undefined, { wrapView: (view) => async (...args) => {
        if (hold && !held && args[1].bodies) { held = true; entered(); await barrier }
        return view(...args)
    } })
    try {
        await h.prepare(); await h.prepare()
        const before = h.owner.sessions.get(SESSION)!
        await h.core.drive.handover(); await h.core.drive.returned()
        hold = true
        const preparation = h.prepare()
        await gate
        let joined = false
        const context = h.owner.waitForCold(SESSION).then(() => { joined = true })
        await Promise.resolve(); await Promise.resolve()
        assert.equal(joined, false, "the rare refresh can become cold; it cannot be treated as an ordinary warm no-op")
        assert.equal(h.owner.sessions.get(SESSION), before)
        release(); await preparation; await context
        assert.equal(joined, true)
        assert.notEqual(h.owner.sessions.get(SESSION), before)
    } finally { release?.(); await h.close() }
})

test("P2 enrollment: native compaction before any owner is retained when ICM first enrolls", async () => {
    const checkpoint = { seq: 0, message: decodeRow({ id: id("before_enrollment"), type: "compaction", status: "completed",
        reason: "auto", summary: "Earlier native work", time: { created: 0 } }) }
    const core = createFake([checkpoint, ...initialRows()], { sessionID: SESSION })
    assert.equal(core.drive.status().mode, "native")
    const h = await harness(undefined, { core })
    try {
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!, view = await core.domain.view(SESSION, { presented: false })
        assert.equal(core.drive.status().mode, "managed")
        assert.ok(view.enrolledSeq! > checkpoint.seq)
        assert.equal(entry.ownerState.compactionProcessedSeq, 0)
        const read = await succeeds(() => readPolicyView(h.context, SESSION, entry, h.config, h.logger))
        assert.equal(handoverBoundaryOf(view, await core.domain.bodies(SESSION, undefined, { presented: false })), null)
        assert.ok(read.basis.mapped.messages.some((message) => message.info.id === checkpoint.message.id))
    } finally { await h.close() }
})

test("P2 W2: enabled:false registers only a no-label declining owner and hands over", async () => {
    const core = createFake(initialRows(), { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await core.drive.enroll(facts())
    const cfg = config(); cfg.enabled = false
    const activation = new Activation(), registrations: any[] = [], reports: string[] = []
    let disposals = 0
    const ctx = new Proxy({ context: { ...core.domain, register: async (input: any) => {
        registrations.push(input)
        const handle = await core.domain.register(input)
        return { dispose: async () => { disposals++; await handle.dispose() } }
    } } }, { get(target, key) {
        if (key !== "context") assert.fail(`disabled activation touched ${String(key)}`)
        return target.context
    } })
    const result = await succeeds(() => activateIcmV2Services(ctx as never, { activation, config: cfg, logger,
        cli: "unused", shim: "unused", toast: async () => assert.fail("disabled activation toast"),
        reportInactive: async (message) => { reports.push(message) },
        createServices: () => assert.fail("disabled activation constructed policy services"),
        loadRuntime: async () => assert.fail("disabled activation imported the runtime"),
    }))
    try {
        assert.equal(registrations.length, 1)
        assert.equal(Object.hasOwn(registrations[0], "labels"), false)
        assert.equal(await registrations[0].owns(SESSION, facts().agent, facts().model), false)
        assert.deepEqual(Object.keys(registrations[0].hooks).sort(), ["floor", "lifecycle", "preRender", "prepared", "project"])
        await core.drive.preRender(facts())
        assert.equal(core.drive.status().mode, "native")
        assert.deepEqual(reports, [])
        assert.ok((await core.domain.bodies(SESSION, undefined, { presented: false })).some((body) =>
            body.type === "compaction" && (body.metadata as any)?.acf?.handover?.owner === "icm"))
    } finally { await result.dispose(); await result.dispose(); assert.equal(disposals, 1) }
})

const PARENT = "ses_owns_parent" as typeof SESSION

test("P2 W3: a missing agent is owned without a parent lookup", async () => {
    const core = createFake([], { sessionID: SESSION })
    let calls = 0
    const cfg = config(); cfg.contextAwareness.disabledAgents = ["build"]
    const candidate = owner(core, cfg, async () => { calls++; return true })
    assert.equal(candidate.registration.owns(SESSION, "" as never, facts().model, { parentID: PARENT }), true)
    assert.equal(calls, 0)
})

test("P2 W6: owns decides a configured name from Core's parentage facts, with no lookup", async () => {
    for (const subagent of [false, true]) {
        const core = createFake([], { sessionID: SESSION }), cfg = config()
        cfg.contextAwareness.disabledAgents = ["build", "other"]
        let calls = 0
        const candidate = owner(core, cfg, async () => { calls++; throw new Error("owns must not look up parentage") })
        const parentage = { parentID: subagent ? PARENT : undefined }
        assert.equal(candidate.registration.owns(SESSION, "build" as never, facts().model, parentage), !subagent)
        assert.equal(candidate.registration.owns(SESSION, "other" as never, facts().model, parentage), !subagent)
        assert.equal(calls, 0)
    }
})

test("P2 W6: preRender's parentage lookup is memoized on success and retried after a failure", async () => {
    const cfg = config(); cfg.contextAwareness.disabledAgents = ["other"]
    for (const subagent of [false, true]) for (const fail of [false, true]) {
        const core = createFake(initialRows(), { sessionID: SESSION, parentID: subagent ? PARENT : undefined })
        let calls = 0
        const candidate = owner(core, cfg, async () => {
            if (++calls === 1 && fail) throw new Error("lookup unavailable")
            return subagent
        })
        const registration = await candidate.register()
        try {
            assert.equal(await core.drive.enroll(facts()), true)
            if (fail) await assert.rejects(Promise.resolve(candidate.registration.hooks.preRender(facts())), /lookup unavailable/)
            await candidate.registration.hooks.preRender(facts())
            const first = candidate.sessions.get(SESSION)
            assert.ok(first?.policy?.enrolledContextAwareness, "policy initialized")
            assert.equal(calls, fail ? 2 : 1, fail ? "a failed lookup is retried, not memoized" : "one lookup")
            // A second initialization for the same session: a fresh entry whose policy must be initialized again.
            candidate.setAside(SESSION)
            await candidate.registration.hooks.preRender(facts())
            const second = candidate.sessions.get(SESSION)
            assert.ok(second && second !== first && second.policy?.enrolledContextAwareness, "the policy was initialized again")
            assert.equal(calls, fail ? 2 : 1, "the successful answer is reused for the session, with no further lookup")
        } finally { await registration.dispose() }
    }
})

test("P2 exclusion: an enrolled excluded subagent hands over, and returns on next registration", async () => {
    const core = createFake(initialRows(), { sessionID: SESSION, parentID: PARENT })
    const first = await owner(core).register()
    try {
        await core.drive.enroll(facts())
        const initial = (await core.domain.view(SESSION, { presented: false })).enrolledSeq!
        const cfg = config(); cfg.contextAwareness.disabledAgents = [facts().agent]
        const excluded = await owner(core, cfg, async () => true).register()
        try {
            await core.drive.enroll(facts())
            assert.equal(core.drive.status().mode, "native")
            const returned = await owner(core).register()
            try {
                assert.equal(await core.drive.enroll(facts()), true)
                const view = await core.domain.view(SESSION, { presented: false })
                assert.equal(core.drive.status().mode, "managed")
                assert.ok(view.enrolledSeq! > initial)
            } finally { await returned.dispose() }
        } finally { await excluded.dispose() }
    } finally { await first.dispose() }
})

test("P2 W4: another owner is an inactive report and is never displaced", async () => {
    const core = createFake(initialRows(), { sessionID: SESSION }), reports: string[] = []
    const first = await core.asOwner("other").register({ ...FOUNDATION_OWNER, owner: "other", owns: async () => true })
    try {
        // owner.register refuses; activation maps the refusal (necessity N5 retired registerIcmV2Owner).
        const error = await owner(core).register().then(() => assert.fail("a second owner must be refused"), (cause: unknown) => cause)
        const message = inactiveRegistrationReport(error)
        if (message !== undefined) reports.push(message)
        assert.equal(reports.length, 1)
        assert.match(reports[0], /inactive.*another context-management plugin/)
        await core.drive.enroll(facts())
        assert.equal((await core.domain.view(SESSION, { presented: false })).owner, "other")
    } finally { await first.dispose() }
})

test("P2 W4 control: a caller/owner mismatch remains a setup defect", async () => {
    const core = createFake([], { sessionID: SESSION }), candidate = owner(core)
    const invalid = { register: () => core.asOwner("other").register(candidate.registration) }
    const error = await invalid.register().then(() => assert.fail("a mismatch must be refused"), (cause: unknown) => cause)
    assert.equal((error as any)?._tag, "ContextOwnerMismatch")
    assert.equal(inactiveRegistrationReport(error), undefined, "a mismatch is a setup defect, not an inactive report")
})

test("P2 B2: copied call IDs decode only after H, preserve unscoped high-water, and accept a copy edit", async () => {
    const h = await harness()
    try {
        await h.prepare()
        const before = h.owner.sessions.get(SESSION)!, head = await h.core.domain.view(SESSION, { presented: false })
        assert.ok((await h.core.domain.commit(SESSION, { base: head.revision, author: { kind: "operator" }, records: [{
            id: "pre_h_block", kind: "carrier", anchor: id("goal"), text: "historical synthesis",
            meta: { v: 2, kind: "legacy-compress", blockId: 7 },
        }, { id: "pre_h_input", kind: "replace", field: "tool.input", target: { messageID: id("body"), callID: "call_read" },
            value: { path: "applied placeholder" }, meta: { v: 2, kind: "applied-call", counter: "old", basis: "character" } }],
            state: encodeIcmV2State({ ...before.ownerState, blockLabelHighWater: 0, importedCompanions: [1] }) })).ok)
        const handover = (await h.core.drive.handover())!
        assert.equal(await h.core.drive.returned(), true)
        await h.prepare()
        const slot = h.owner.sessions.get(SESSION)!
        assert.equal(slot.ownerState.blockLabelHighWater, 7)
        assert.equal(slot.policy!.outputAuthority.nextCompressBlockId, 8)
        assert.deepEqual(slot.ownerState.importedCompanions, [1], "scope never erases owner-state provenance")
        // The warm policy reader must repair an old low K-8 value itself; a cold
        // load's preceding census must not accidentally make this check pass.
        const low = { ...slot.ownerState, blockLabelHighWater: 0 }
        const current = await h.core.domain.view(SESSION, { presented: false })
        assert.ok((await h.core.domain.commit(SESSION, { base: current.revision, author: { kind: "operator" }, records: [], state: encodeIcmV2State(low) })).ok)
        slot.ownerState = low
        slot.policy!.outputAuthority.nextCompressBlockId = 1
        const read = await succeeds(() => readPolicyView(h.context, SESSION, slot, h.config, h.logger))
        assert.equal(slot.ownerState.blockLabelHighWater, 7)
        assert.equal(slot.policy!.outputAuthority.nextCompressBlockId, 8)
        assert.ok(read.basis.view.rows.every((row) => row.seq >= handover.boundary.seq))
        assert.ok(read.basis.view.records.every((entry) => entry.createdSeq > handover.boundary.seq))
        assert.equal(h.logs.some((text) => text.includes("imported companion skipped")), false)
        const copy = read.basis.view.rows.find((row) => row.type === "assistant" &&
            read.basis.mapped.messages.some((message) => message.info.id === row.id && message.parts.some((part) => part.type === "tool" && part.callID === "call_read")))!
        assert.ok(copy)
        assert.ok((await h.core.domain.commit(SESSION, { base: read.basis.revision, author: { kind: "operator" }, records: [{
            id: "post_h_edit", kind: "replace", field: "tool.output", target: { messageID: copy.id as never, callID: "call_read" }, value: "new distillation",
            meta: { v: 2, kind: "tool", source: "extract-distill", form: "extract-distill" },
        }] })).ok)
        const next = await succeeds(() => readPolicyView(h.context, SESSION, slot, h.config, h.logger))
        const tool = next.messages.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.callID === "call_read")
        assert.equal(tool?.type === "tool" && "output" in tool.state && tool.state.output, "new distillation")
        const raw = await h.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
        assert.ok(raw.records.some((entry) => entry.id === "pre_h_block" && !entry.retired))
        const loaded = await loadIcmV2State(h.context, SESSION, raw)
        assert.equal(loaded.state.blockLabelHighWater, 7)
        assert.deepEqual((await readAppliedCallAccounting(h.context, { sessionID: SESSION, revision: raw.revision })).calls, [])
    } finally { await h.close() }
})

test("P2 B2 controls: unmarked compactions and copied marks are not handover boundaries", () => {
  assert.doesNotThrow(() => {
    const view: any = { rows: [{ id: "msg_plain", seq: 1 }, { id: "msg_h", seq: 2 }, { id: "msg_copy", seq: 3 }], records: [], commits: [] }
    const plain = { id: "msg_plain", type: "compaction", status: "completed", metadata: {} }
    const hand = { id: "msg_h", type: "compaction", status: "completed", metadata: { acf: { handover: { owner: "icm" } } } }
    const copy = { id: "msg_copy", type: "compaction", status: "completed", metadata: { acf: { handover: { owner: "icm" }, copyOf: "msg_h" } } }
    assert.equal(handoverBoundaryOf(view, [plain]), null)
    assert.equal(handoverBoundaryOf(view, [plain, hand, copy]), 2)
    assert.equal(handoverBoundaryOf(view, [{ ...hand, status: "running" }]), null)
    assert.equal(scopeToHandover(view, null), view)
    assert.deepEqual(scopeHandoverBodies(view, [plain, hand, copy], 2).map((body) => body.id), ["msg_h", "msg_copy"])
    for (const body of [
        { ...hand, type: "user" }, { ...hand, metadata: null }, { ...hand, metadata: [] },
        { ...hand, metadata: { acf: [] } }, { ...hand, metadata: { acf: {} } }, { ...hand, metadata: { acf: { handover: [] } } },
        { ...hand, metadata: { acf: { handover: { owner: 42 } } } },
    ]) assert.doesNotThrow(() => assert.equal(handoverBoundaryOf(view, [body]), null))
    const later = { ...hand, id: "msg_later" }
    const multiple = { ...view, rows: [...view.rows, { id: later.id, seq: 5 }] }
    assert.equal(handoverBoundaryOf(multiple, [later, hand]), 5, "choose the latest mark, not array order")
    assert.equal(handoverBoundaryOf(view, [{ ...hand, id: "msg_no_longer_in_view" }]), null)
    // Mechanical cut contract, not a claim Core emits owner records/commits at H.
    const equality = { ...view, records: [{ id: "before", createdSeq: 1 }, { id: "at", createdSeq: 2 }, { id: "after", createdSeq: 3 }],
        commits: [{ revision: 1 }, { revision: 2 }, { revision: 3 }] }
    const scoped = scopeToHandover(equality, 2)
    assert.deepEqual(scoped.rows.map((row: any) => row.id), ["msg_h", "msg_copy"])
    assert.deepEqual(scoped.records.map((record: { id: string }) => record.id), ["after"])
    assert.deepEqual(scoped.commits.map((commit: { revision: number }) => commit.revision), [3])
  })
})

test("P2 B2 metadata: ordinary paths skip header reads but explicit authority still reads an empty native session", async () => {
    let reads = 0
    const hand = { id: "msg_metadata_h", type: "compaction", status: "completed", metadata: { acf: { handover: { owner: "icm" } } } }
    const core = { bodies: async (_id: unknown, ids: unknown) => { reads++; assert.deepEqual(ids, [hand.id]); return [hand] } } as unknown as Parameters<typeof readHandoverBoundary>[0]
    const view: any = { rows: [{ id: hand.id, seq: 2, type: "compaction" }], records: [], commits: [] }
    assert.equal(await succeeds(() => readHandoverBoundary(core, SESSION, { ...view, rows: [] })), null)
    assert.equal(await succeeds(() => readHandoverBoundary(core, SESSION, { ...view, rows: [] }, true)), null)
    assert.equal(reads, 0)
    assert.equal(await succeeds(() => readHandoverBoundary(core, SESSION, view)), null)
    assert.equal(reads, 0)
    assert.equal(await succeeds(() => readHandoverBoundary(core, SESSION, view, true)), 2)
    assert.equal(reads, 1)
    assert.equal(await succeeds(() => readHandoverBoundary(core, SESSION, { ...view, records: [{ createdSeq: 1 }] })), 2)
    assert.equal(reads, 2)
    assert.equal(await succeeds(() => readHandoverBoundary(core, SESSION, { ...view, commits: [{ revision: 1 }] })), 2)
    assert.equal(reads, 3)
})

test("P2 B2 cold: snapshot restart after return scopes copies and retains the block high-water", async () => {
    const h = await harness()
    let snapshot: ReturnType<typeof h.core.drive.snapshot>
    let boundary: number
    try {
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!, view = await h.core.domain.view(SESSION, { presented: false })
        assert.ok((await h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [{
            id: "cold_old_block", kind: "carrier", anchor: id("goal"), text: "old synthesis",
            meta: { v: 2, kind: "legacy-compress", blockId: 7 },
        }], state: encodeIcmV2State({ ...entry.ownerState, blockLabelHighWater: 0 }) })).ok)
        boundary = (await h.core.drive.handover())!.boundary.seq
        assert.equal(await h.core.drive.returned(), true)
        snapshot = h.core.drive.snapshot()
    } finally { await h.close() }
    const cold = await harness(undefined, { snapshot })
    try {
        const unscoped = await cold.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
        assert.equal(decodeIcmV2State(unscoped.state).blockLabelHighWater, 0)
        assert.equal((await succeeds(() => loadIcmV2State(cold.context, SESSION, unscoped))).state.blockLabelHighWater, 7)
        await cold.prepare()
        const entry = cold.owner.sessions.get(SESSION)!
        assert.equal(entry.ownerState.compactionProcessedSeq, boundary)
        assert.equal(entry.ownerState.blockLabelHighWater, 7)
        assert.equal(entry.policy!.outputAuthority.nextCompressBlockId, 8)
        const read = await succeeds(() => readPolicyView(cold.context, SESSION, entry, cold.config, cold.logger))
        assert.ok(read.basis.view.rows.every((row) => row.seq >= boundary))
    } finally { await cold.close() }
})

test("P2 B2 background: pre-H input and withholding heads are never retired or rebound after return", async () => {
    const h = await harness((cfg) => { cfg.tools.settings.appliedCallPlaceholders = true })
    try {
        await h.prepare(); await h.drainAppliedJobs()
        const view = await h.core.domain.view(SESSION, { presented: false })
        assert.ok((await h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [
            { id: "old_input", kind: "replace", field: "tool.input", target: { messageID: id("body"), callID: "call_read" },
                value: { icm: "old placeholder" }, meta: { v: 2, kind: "applied-call", counter: "old", basis: "character" } },
            { id: "old_withholding", kind: "replace", field: "tool.output", target: { messageID: id("body"), callID: "call_read" },
                value: "withheld before handover", recoverable: true, meta: { v: 2, kind: "withholding", counter: "old", tier: "reproducible", withheldTokens: 7 } },
        ] })).ok)
        await h.core.drive.handover(); await h.core.drive.returned()
        const before = (await h.core.domain.view(SESSION, { presented: false, bodies: true })).records
            .filter((entry) => ["old_input", "old_withholding"].includes(entry.id))
        await h.prepare(); await h.drainAppliedJobs(); h.clearCalls()
        for (let n = 0; n < 2; n++) { await h.prepare(); await h.drainAppliedJobs() }
        const after = (await h.core.domain.view(SESSION, { presented: false, bodies: true })).records
            .filter((entry) => ["old_input", "old_withholding"].includes(entry.id))
        assert.deepEqual(after, before)
        assert.equal(h.owner.sessions.get(SESSION)!.accounting!.withholdingIDs!.size, 0)
        assert.equal(h.owner.sessions.get(SESSION)!.accounting!.appliedIDs!.size, 0)
        assert.equal(h.calls.allBodies, 0, "historical products cannot force full policy reads on ordinary returned steps")
    } finally { await h.close() }
})

test("P2 B2 revert control: reverting past H restores pre-H records despite the later enrolledSeq", async () => {
    const h = await harness()
    try {
        await h.prepare()
        const view = await h.core.domain.view(SESSION, { presented: false })
        assert.ok((await h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [{
            id: "revert_old_block", kind: "carrier", anchor: id("goal"), text: "old synthesis",
            meta: { v: 2, kind: "legacy-compress", blockId: 7 },
        }] })).ok)
        const boundary = (await h.core.drive.handover())!.boundary.seq
        await h.core.drive.returned(); await h.prepare()
        const enrollment = h.owner.sessions.get(SESSION)!.accounting!.enrolledSeq!
        await h.core.drive.revert(boundary)
        const entry = h.owner.sessions.get(SESSION)!
        const read = await readPolicyView(h.context, SESSION, entry, h.config, h.logger)
        assert.ok(read.basis.view.records.some((record) => record.id === "revert_old_block"))
        assert.equal(read.basis.view.enrolledSeq, enrollment)
        assert.ok(read.snapshot.view.activeBlocks.has(7))
    } finally { await h.close() }
})

test("P2 W5: real handed-over refusal cancels its slot, and the marker refuses a stale browse", async () => {
    for (const via of ["commit", "browse"]) {
      const h = await harness()
      try {
        await h.prepare()
        const stale = h.owner.sessions.get(SESSION)!
        const core = observeHandoverContext(h.context, (sessionID) => h.owner.setAside(sessionID, ICM_NOT_MANAGING),
            (sessionID) => h.owner.sessions.get(sessionID)?.policy ?? undefined)
        const handover = (await h.core.drive.handover())!
        const view = await core.view(SESSION, { presented: false })
        const boundary = await readHandoverBoundary(core, SESSION, view, true)
        assert.equal(boundary, handover.boundary.seq)
        if (via === "browse") assert.throws(() => rejectHandedOver(view, boundary, captureHandoverRefusal(core, SESSION)), /not managing this session now/)
        else {
            const result = await core.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [] })
            assert.equal(result.ok, false)
            if (!result.ok) assert.equal(commitRefusalMessage(result), ICM_NOT_MANAGING)
        }
        assert.equal(h.owner.sessions.has(SESSION), false, via)
        assert.equal(stale.policy, null, via)
        assert.equal(await h.core.drive.returned(), true)
        const returned = await core.view(SESSION, { presented: false })
        assert.doesNotThrow(() => rejectHandedOver(returned, boundary, captureHandoverRefusal(core, SESSION)))
      } finally { await h.close() }
    }
})

for (const snapshots of ["off", "management", "all"] as const) test(`P2 W5 canceled capture: ${snapshots} snapshots never dereference or report the revoked policy`, async () => {
    const h = await harness((cfg) => { cfg.snapshots = snapshots })
    try {
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!, policy = entry.policy!
        // The native trace takes this same cancellation path through the W5 observer.
        // Keep the real Core handover and lifecycle drop; inject only the failing callback.
        h.services.reconcile = async () => {
            assert.ok(await h.core.drive.handover())
            h.owner.setAside(SESSION, ICM_NOT_MANAGING)
            throw new Error(ICM_NOT_MANAGING)
        }
        const event = h.event("revoked_capture")
        await assert.doesNotReject(() => h.driver.context(event))
        assert.equal(h.core.drive.status().mode, "native")
        assert.equal(h.owner.sessions.has(SESSION), false)
        assert.equal(entry.policy, null)
        assert.ok(policy, "the captured lifetime existed before its revocation")
        assert.equal(event.system.length, 1, "no ICM system part from the revoked lifetime")
        assert.deepEqual(event.tail, [])
        assert.equal(h.logs.includes("ICM row capture failed; row consumed"), false)
    } finally { await h.close() }
})

test("P2 W5 capture control: a genuine current-lifetime failure is still reported", async () => {
    const h = await harness((cfg) => { cfg.snapshots = "management" })
    try {
        await h.prepare()
        const entry = h.owner.sessions.get(SESSION)!
        h.services.reconcile = async () => { throw new Error("current capture defect") }
        await assert.doesNotReject(() => h.driver.context(h.event("current_capture_defect")))
        assert.equal(h.owner.sessions.get(SESSION), entry)
        assert.ok(entry.policy)
        assert.ok(h.logs.includes("ICM row capture failed; row consumed"))
    } finally { await h.close() }
})

test("P2 W5 control: floor-window is busy/retry, never a handover", async () => {
    const core = createFake([], { sessionID: SESSION })
    let drops = 0
    const context = observeHandoverContext({ ...core.domain, commit: async () => ({ ok: false, rejected: [{ code: "floor-window" }] }) }, () => { drops++ }, () => undefined)
    const result = await context.commit(SESSION, { base: 0, author: { kind: "operator" }, records: [] })
    assert.equal(drops, 0)
    if (!result.ok) assert.match(commitRefusalMessage(result), /busy.*retry/)
})

test("P2 W5 late refusal: a delayed old rejection cannot discard the returned lifetime", async () => {
    const h = await harness()
    let release!: () => void
    let pending: Promise<unknown> | undefined
    try {
        await h.prepare()
        const old = h.owner.sessions.get(SESSION)!
        await h.core.drive.handover()
        let entered!: () => void
        const enteredGate = new Promise<void>((resolve) => { entered = resolve })
        const barrier = new Promise<void>((resolve) => { release = resolve })
        const context = observeHandoverContext({ ...h.context, commit: async (sessionID, batch) => {
            const result = await h.core.domain.commit(sessionID, batch)
            assert.equal(result.ok, false)
            entered(); await barrier
            return result
        } }, (sessionID) => h.owner.setAside(sessionID, ICM_NOT_MANAGING), (sessionID) => h.owner.sessions.get(sessionID)?.policy ?? undefined)
        const view = await context.view(SESSION, { presented: false })
        pending = context.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [] })
        await enteredGate
        await h.core.drive.returned(); await h.prepare()
        const returned = h.owner.sessions.get(SESSION)!
        assert.notEqual(returned, old)
        returned.policy!.contextAwareness.managementPhaseActive = true
        returned.policy!.stagedOps.push({ tool: "prune", seq: 1, callIDs: ["new_lifetime_call"], origins: new Map(), plannedDelta: 1, counterEpoch: "test" })
        release(); await pending
        assert.equal(h.owner.sessions.get(SESSION), returned, "a refusal belongs to the lifetime that dispatched it, not a later return")
        assert.equal(returned.policy!.contextAwareness.managementPhaseActive, true)
        assert.equal(returned.policy!.stagedOps.length, 1)
    } finally { release?.(); await pending; await h.close() }
})

test("P2 W5 late browse: a delayed native view cannot discard the returned lifetime", async () => {
    const h = await harness()
    let release!: () => void
    let reading: Promise<void> | undefined
    try {
        await h.prepare()
        const old = h.owner.sessions.get(SESSION)!
        await h.core.drive.handover()
        let entered!: () => void
        const enteredGate = new Promise<void>((resolve) => { entered = resolve })
        const barrier = new Promise<void>((resolve) => { release = resolve })
        const context = observeHandoverContext({ ...h.context, view: async (...args) => {
            const view = await h.core.domain.view(...args)
            entered(); await barrier
            return view
        } }, (sessionID) => h.owner.setAside(sessionID, ICM_NOT_MANAGING), (sessionID) => h.owner.sessions.get(sessionID)?.policy ?? undefined)
        reading = assert.rejects(readPolicyView(context, SESSION, old, h.config, h.logger), /not managing this session now/)
        await enteredGate
        await h.core.drive.returned(); await h.prepare()
        const returned = h.owner.sessions.get(SESSION)!
        assert.notEqual(returned, old)
        release(); await reading
        assert.equal(h.owner.sessions.get(SESSION), returned)
        assert.ok(returned.policy, "the refusal acts only on the lifetime captured before the metadata awaits")
    } finally { release?.(); await reading; await h.close() }
})

test("P2 W5 command browse: native refusal parks the current slot and a return reads again", async () => {
    const h = await harness(), activation = new Activation()
    try {
        await h.prepare()
        const context = observeHandoverContext(h.context, (sessionID) => h.owner.setAside(sessionID, ICM_NOT_MANAGING),
            (sessionID) => h.owner.sessions.get(sessionID)?.policy ?? undefined)
        const native = createIcmV2CommandServices({ context, activation, config: h.config, logger: h.logger,
            getSlot: (sessionID) => h.owner.sessions.get(sessionID) })
        await h.core.drive.handover()
        await assert.rejects(native.readMessages(SESSION), /not managing this session now/)
        assert.equal(h.owner.sessions.has(SESSION), false)
        await h.core.drive.returned(); await h.prepare()
        await assert.doesNotReject(native.readMessages(SESSION))
    } finally { await activation.dispose(); await h.close() }
})

test("P2 auto: owned true and false both use the non-degraded input boundary without warning", async () => {
    for (const auto of [true, false]) {
        const h = await harness()
        try {
            const f = await h.prepare(undefined, { context: 1_000_000, input: 900_000, output: 32_000, auto, ceiling: 500_000 })
            const entry = h.owner.sessions.get(SESSION)!, event = h.event(`auto_${auto}`)
            entry.policy!.contextAwareness.managementPhaseActive = true
            await h.services.reconcile(event, f, entry, { isNewTurn: false })
            await h.services.accounting.project({ ...f, assistantMessageID: event.assistantMessageID!, attempt: 0,
                revision: entry.accounting!.expectedRevision, request: { ...request(event.messages), system: event.system }, sources: h.sources(event) })
            assert.equal(h.services.accounting.getFrame(SESSION)?.projection?.effectiveBoundary, 900_000)
            assert.equal(entry.policy!.lastOverflowProjection?.effectiveBoundary, 900_000)
            assert.equal(h.logs.some((text) => /auto-compaction detected|compaction operator warning/.test(text)), false)
        } finally { await h.close() }
    }
})

test("P2 auto fallback: post-floor severity uses the known input window, not native-auto degradation", async () => {
    const h = await createA3Fixture({ carrier: "allow", model: facts().model,
        change(cfg) { cfg.contextAwareness.thresholds = { advisory: 0, managementPhase: 0, critical: 1 } } })
    try {
        h.window(500_000, 900_000)
        await succeeds(() => h.prepare("msg_p2_fallback_reading"))
        await h.complete("msg_p2_fallback_reading", undefined, [{ type: "text", text: "counted" }], { tokens: usage(100_000) })
        h.append({ id: "msg_p2_fallback_source", type: "assistant", agent: "build", model: facts().model, finish: "tool-calls",
            time: { created: 1000, completed: 1001 }, content: [tool("call_p2_fallback_source", "current input evidence ".repeat(60_000))] })
        const step = await succeeds(() => h.prepare("msg_p2_fallback_floor", 0, { finish: false }))
        assert.equal(h.services.accounting.getFrame(h.sid)!.counter.kind, "bytelen")
        assert.equal(step.projection.overTrigger, true)
        assert.equal((await h.floor(step)).floor.accepted, "commit")
        const render = h.services.renderAfterFloor
        let governing: { figure?: number; critical: boolean } | undefined
        Object.assign(h.services, { renderAfterFloor: async (...args: Parameters<typeof render>) => {
            const policy = h.state()
            // The explicit component fallback is still the subject. The event is
            // now genuine new withholding, not an unproved overflowEvent flag.
            Reflect.deleteProperty(policy, "modelContextLimit")
            Reflect.deleteProperty(policy.contextAwareness, "usableCapacity")
            policy.contextAwareness.criticalActive = false
            Object.assign(args[1].capacity, { auto: true })
            const result = await render(...args)
            assert.equal(policy.modelContextLimit, undefined)
            assert.equal(policy.contextAwareness.usableCapacity, undefined)
            governing = { figure: policy.lastOverflowProjection?.projectedTokens, critical: policy.contextAwareness.criticalActive }
            return result
        } })
        await succeeds(() => h.prepare("msg_p2_fallback_floor", 0, { promote: false }))
        assert.ok(h.services.floorFacts(h.sid)!.acceptedReceipts.at(-1)!.census!.selectedCount > 0)
        assert.ok(governing?.figure != null && governing.figure > 9_000, "the governing figure exceeds one percent of the known 900k input window")
        assert.equal(governing.critical, true, "the auto-on fallback would supply null and leave the cleared severity unrefreshed")
    } finally { await h.close() }
})

test("P2 QAL: real floor window defers an input restoration until the next preparation", async () => {
    const fullInput = { targets: [{ id: "msg0001-abcdef", distillation: "retained findings and their warrant ".repeat(100) }] }
    const call = (callID: string, name: string, input: object) => ({ type: "tool", id: callID, name,
        state: { status: "completed", input, content: [{ type: "text", text: "body" }] }, time: { created: 1, completed: 2 } })
    const rows = [
        { seq: 1, message: decodeRow({ id: id("window_user"), type: "user", text: "goal", time: { created: 1 } }) },
        { seq: 2, message: decodeRow({ id: id("window_stage"), type: "assistant", agent: "build", model: facts().model,
            content: [call("call_WINDOWSTAGE", "extract-distill", fullInput)], time: { created: 2, completed: 3 } }) },
        { seq: 3, message: decodeRow({ id: id("window_tail"), type: "assistant", agent: "build", model: facts().model,
            content: [call("call_WINDOWTAIL", "read", {})], time: { created: 3, completed: 4 } }) },
    ]
    const core = createFake(rows, { sessionID: SESSION }), cfg = config()
    cfg.tools.settings.appliedCallPlaceholders = false
    const entry = createIcmV2SessionState<PolicyBasis, ShellResultSpan>(); entry.policy = createSessionState(); entry.policy.sessionId = SESSION
    const attempts: Array<{ batch: any; result: any }> = [], warnings: unknown[] = [], logs: unknown[] = [], restored: unknown[] = []
    const context = { ...core.domain, commit: async (sessionID: typeof SESSION, batch: any) => {
        const result = await core.domain.commit(sessionID, batch); attempts.push({ batch, result }); return result
    } }
    const reconciler = createAppliedCallReconciler({ core: context, config: cfg,
        select: () => ({ counter: { kind: "test", count: (text) => text.length, countBatch: (texts) => texts.join(" ").length }, suppressed: new Set() }),
        track() {}, restored: (_id, value) => { restored.push(value) }, log: (...args) => logs.push(args), warn: (...args) => warnings.push(args) })
    const handle = await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, hooks: {
        ...FOUNDATION_OWNER.hooks, preRender: (input) => reconciler.preRender(input, entry),
        floor: async (input) => ({ commit: { base: input.revision, records: [{ id: "window_floor", kind: "replace", field: "tool.output",
            target: { messageID: id("window_tail"), callID: "call_WINDOWTAIL" }, value: "withheld by floor", recoverable: true,
            meta: { v: 2, kind: "withholding", counter: "test", tier: "reproducible", withheldTokens: 10 } }] } }),
    } })
    try {
        await core.drive.enroll(facts())
        const start = await core.domain.view(SESSION, { presented: false })
        assert.ok((await core.domain.commit(SESSION, { base: start.revision, author: { kind: "operator" }, records: [{
            id: "window_input", kind: "replace", field: "tool.input", target: { messageID: id("window_stage"), callID: "call_WINDOWSTAGE" },
            value: { targets: [{ id: "msg0001-abcdef", distillation: "applied product placeholder" }] },
            meta: { v: 2, kind: "applied-call", counter: "old", basis: "character" },
        }] })).ok)
        const before = await core.domain.view(SESSION, { presented: false })
        const floor = await core.drive.floor({ sessionID: SESSION, revision: before.revision, projected: 100_000, tailSeq: 3, mode: "prepare" })
        assert.equal(floor.floor.accepted, "commit", "the actual private floor batch opens and survives the window")
        await core.drive.preRender(facts())
        assert.equal(attempts.length, 1, "no futile immediate reread/retry inside the same window")
        assert.deepEqual(attempts[0].result.rejected.map((item: any) => item.code), ["floor-window"])
        assert.equal(reconciler.status(SESSION).blocked, false)
        assert.equal(reconciler.status(SESSION).pending, true)
        assert.equal(warnings.length, 0)
        assert.equal(restored.length, 0, "a refused write emits no accounting fact")
        assert.match(JSON.stringify(logs), /deferred by floor window/)
        const current = await core.domain.view(SESSION, { presented: false })
        const stateOnly = await commitIcmV2State(context, SESSION, { base: current.revision, author: { kind: "preparation" }, state: entry.ownerState })
        assert.ok(stateOnly.ok, "K-8-only writes remain admissible in the same real window")
        assert.equal(Object.hasOwn(attempts.at(-1)!.batch, "labels"), false, "state-only means no labels key, even null")
        const prepared = await core.domain.view(SESSION, { presented: false })
        await core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("window_tail"), attempt: 0,
            revision: prepared.revision, boundary: "latest", request: request([]) })
        await core.drive.preRender(facts())
        assert.equal(attempts.filter((attempt) => attempt.batch.retire?.includes("window_input")).length, 2, "exactly one refused and one later accepted restoration")
        assert.ok(attempts.at(-1)!.result.ok)
        assert.equal(restored.length, 1)
        assert.equal(warnings.length, 0)
        const final = await core.domain.view(SESSION, { presented: false, bodies: true })
        assert.equal(final.records.find((record) => record.id === "window_input")!.retired?.reason, "owner")
        assert.equal(final.records.find((record) => record.id === "window_floor")!.retired, undefined)
        const shown = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: "latest" })
        const stage: any = shown.find((body) => body.id === id("window_stage"))
        assert.deepEqual(stage.content[0].state.input, fullInput)
    } finally { reconciler.dispose(); await handle.dispose() }
})

test("P2 B2 normalization: pre-H pending pricing cannot wedge return, and neither proof nor original credit is deleted", async () => {
    // A decoded owner/commit fixture isolates admission, not the accuracy of the
    // original estimator. Real Core supplies the keep-only normalization receipt.
    const rows = initialRows()
    Object.assign(rows[0].message, { metadata: { source: "goal", goalID: "p2-normalization" } })
    const core = createFake(rows, { sessionID: SESSION })
    const handle = await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    const initial = { ...createIcmV2State(), writerSessionID: SESSION, stats: { manageTokenCounter: 0, totalManageTokens: 11_000 } }
    const original: AccountingDelta = { counter: "test", total: 1500, pre: 1500, post: 0,
        raw: { total: 1500, pre: 1500, post: 0 }, management: { total: 1000, epoch: null } }
    let reads = 0
    const unbind = bindIcmV2NormalizationReader(core.domain, async () => { reads++; throw new Error("unsettled normalization probe") })
    try {
        await core.drive.enroll(facts())
        const start = await core.domain.view(SESSION, { presented: false })
        const applied = await core.domain.commit(SESSION, { base: start.revision, author: { kind: "preparation" }, records: [{
            id: "old_normalized", kind: "omit", intervals: [{ lo: 1, hi: 1 }], keep: [],
        }], delta: original, state: encodeIcmV2State(initial) })
        assert.ok(applied.ok && applied.normalized?.length)
        if (!applied.ok) return
        const old = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
        assert.deepEqual(pendingIcmV2Normalizations(old, initial).map((commit) => commit.revision), [applied.revision])
        await assert.rejects(loadIcmV2State(core.domain, SESSION, old), /unsettled normalization probe/)
        assert.equal(reads, 1, "positive control really enters the live normalization reader")
        const handover = (await core.drive.handover())!
        await core.drive.returned()
        const returned = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
        const loaded = await succeeds(() => loadIcmV2State(core.domain, SESSION, returned))
        assert.equal(reads, 1, "materialized historical products never invoke today's pricer")
        assert.deepEqual(loaded.normalizations, [])
        assert.equal(loaded.state.stats.totalManageTokens, 11_000, "the original estimated lifetime credit is retained, not silently claimed corrected")
        assert.equal(loaded.state.normalizationsAdoptedThrough, initial.normalizationsAdoptedThrough)
        assert.deepEqual(returned.commits.find((commit) => commit.revision === applied.revision), old.commits.find((commit) => commit.revision === applied.revision))
        assert.deepEqual(returned.records.find((record) => record.id === "old_normalized"), old.records.find((record) => record.id === "old_normalized"))
        assert.deepEqual(pendingIcmV2Normalizations(returned, loaded.state, handover.boundary.seq), [])
        const cold = await harness(undefined, { snapshot: core.drive.snapshot() })
        try {
            await cold.prepare()
            const slot = cold.owner.sessions.get(SESSION)!
            assert.equal(slot.ownerState.compactionProcessedSeq, handover.boundary.seq)
            assert.equal(slot.ownerState.stats.totalManageTokens, 11_000)
            assert.equal(slot.ownerState.normalizationsAdoptedThrough, initial.normalizationsAdoptedThrough)
        } finally { await cold.close() }
        // A post-H normalization is not accidentally excused with the historical one.
        const newSeq = core.drive.snapshot().clock + 1, nextGoal = id("normalization_next_goal")
        core.drive.append({ seq: newSeq, message: decodeRow({ id: nextGoal, type: "user", text: "new protected goal",
            metadata: { source: "goal", goalID: "p2-next" }, time: { created: newSeq } }) })
        const next = await core.domain.commit(SESSION, { base: returned.revision, author: { kind: "preparation" }, records: [{
            id: "new_normalized", kind: "omit", intervals: [{ lo: newSeq, hi: newSeq }], keep: [],
        }], delta: original, state: encodeIcmV2State(loaded.state) })
        assert.ok(next.ok && next.normalized?.length)
        if (!next.ok) return
        const newer = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
        assert.deepEqual(pendingIcmV2Normalizations(newer, loaded.state, handover.boundary.seq).map((commit) => commit.revision), [next.revision])
        assert.doesNotThrow(() => correctedManagementState(loaded.state, original,
            { counter: "test", total: 0, pre: 0, post: 0, management: { total: 0, epoch: null } },
            next.revision, true, scopeToHandover(newer, handover.boundary.seq).commits),
        "a historical pre-H credit cannot block a later in-scope adoption prefix")
        await assert.rejects(loadIcmV2State(core.domain, SESSION, newer), /unsettled normalization probe/)
        assert.equal(reads, 2)
    } finally { unbind(); await handle.dispose() }
})
