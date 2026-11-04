import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { facts, SESSION, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { Activation } from "../lib/host/v2/activation"
import { activateIcmV2Services } from "../lib/host/v2/activation-services"
import { createIcmV2Owner, registerIcmV2Owner } from "../lib/host/v2/owner"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { encodeIcmV2State } from "../lib/host/v2/state"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { loadIcmV2State } from "../lib/host/v2/loaded-state"
import { readAppliedCallAccounting } from "../lib/host/v2/applied-call-restorations"
import {
    handoverBoundaryOf, scopeToHandover, scopeHandoverBodies, readHandoverBoundary,
    observeHandoverContext, rejectHandedOver, ICM_NOT_MANAGING, commitRefusalMessage,
} from "../lib/host/v2/handover"
import { harness, id, initialRows, request } from "./host-v2-services-fixture"

const logger: any = { debug() {}, warn() {}, error() {}, info() {}, forSession() { return this } }
const config = () => { const value = deepCloneConfig(defaultConfig); value.snapshots = "off"; return value }
const owner = (core: ReturnType<typeof createFake>, cfg = config(), isSubagent = async (_id: typeof SESSION) => false) =>
    createIcmV2Owner({ context: core.domain }, {
        config: cfg, enrollmentReady: () => true, isSubagent,
        reader: { restore: async () => {}, operationSurvives: async () => true },
        hooks: FOUNDATION_OWNER.hooks, invalidatePlaceholders() {}, queueDropped() {}, log() {}, warn() {},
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

test("P2 W2: enabled:false registers only a no-label declining owner and hands over", async () => {
    const core = createFake(initialRows(), { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await core.drive.enroll(facts())
    const cfg = config(); cfg.enabled = false
    const activation = new Activation(), registrations: any[] = [], reports: string[] = []
    const ctx = new Proxy({ context: { ...core.domain, register: async (input: any) => {
        registrations.push(input); return core.domain.register(input)
    } } }, { get(target, key) {
        if (key !== "context") assert.fail(`disabled activation touched ${String(key)}`)
        return target.context
    } })
    const result = await activateIcmV2Services(ctx as never, { activation, config: cfg, logger,
        cli: "unused", shim: "unused", toast: async () => assert.fail("disabled activation toast"),
        reportInactive: async (message) => { reports.push(message) },
        createServices: () => assert.fail("disabled activation constructed policy services"),
        loadRuntime: async () => assert.fail("disabled activation imported the runtime"),
    })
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
    } finally { await result.dispose() }
})

test("P2 W3: a missing agent is owned without a parent lookup", async () => {
    const core = createFake([], { sessionID: SESSION })
    let calls = 0
    const cfg = config(); cfg.contextAwareness.disabledAgents = ["build"]
    const candidate = owner(core, cfg, async () => { calls++; return true })
    assert.equal(await candidate.registration.owns(SESSION, "" as never, facts().model), true)
    assert.equal(calls, 0)
})

test("P2 W6: successful primary and subagent parentage is memoized per session", async () => {
    for (const subagent of [false, true]) {
        const core = createFake([], { sessionID: SESSION }), cfg = config()
        cfg.contextAwareness.disabledAgents = ["build", "other"]
        let calls = 0
        const candidate = owner(core, cfg, async () => { calls++; return subagent })
        assert.equal(await candidate.registration.owns(SESSION, "build" as never, facts().model), !subagent)
        assert.equal(await candidate.registration.owns(SESSION, "other" as never, facts().model), !subagent)
        assert.equal(calls, 1)
    }
})

test("P2 W6 control: failed parentage is retried, not memoized as a decline", async () => {
    const core = createFake([], { sessionID: SESSION }), cfg = config()
    cfg.contextAwareness.disabledAgents = ["build"]
    let calls = 0
    const candidate = owner(core, cfg, async () => { if (++calls === 1) throw new Error("lookup unavailable"); return false })
    await assert.rejects(candidate.registration.owns(SESSION, "build" as never, facts().model), /lookup unavailable/)
    assert.equal(await candidate.registration.owns(SESSION, "build" as never, facts().model), true)
    assert.equal(await candidate.registration.owns(SESSION, "build" as never, facts().model), true)
    assert.equal(calls, 2)
})

test("P2 exclusion: an enrolled excluded subagent hands over, and returns on next registration", async () => {
    const core = createFake(initialRows(), { sessionID: SESSION })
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
        assert.equal(await registerIcmV2Owner(owner(core), async (message) => { reports.push(message) }), undefined)
        assert.equal(reports.length, 1)
        assert.match(reports[0], /inactive.*another context-management plugin/)
        await core.drive.enroll(facts())
        assert.equal((await core.domain.view(SESSION, { presented: false })).owner, "other")
    } finally { await first.dispose() }
})

test("P2 W4 control: a caller/owner mismatch remains a setup defect", async () => {
    const core = createFake([], { sessionID: SESSION }), candidate = owner(core)
    const invalid = { register: () => core.asOwner("other").register(candidate.registration) }
    let reports = 0
    await assert.rejects(registerIcmV2Owner(invalid as never, async () => { reports++ }),
        (error: any) => error?._tag === "ContextOwnerMismatch")
    assert.equal(reports, 0)
})

test("P2 B2: copied call IDs decode only after H, preserve unscoped high-water, and accept a copy edit", async () => {
    const h = await harness()
    try {
        await h.prepare()
        const before = h.owner.sessions.get(SESSION)!, head = await h.core.domain.view(SESSION, { presented: false })
        assert.ok((await h.core.domain.commit(SESSION, { base: head.revision, author: { kind: "operator" }, records: [{
            id: "pre_h_block", kind: "carrier", anchor: id("goal"), text: "historical synthesis",
            meta: { v: 2, kind: "legacy-compress", blockId: 7 },
        }], state: encodeIcmV2State({ ...before.ownerState, blockLabelHighWater: 0, importedCompanions: [1] }) })).ok)
        const handover = (await h.core.drive.handover())!
        assert.equal(await h.core.drive.returned(), true)
        await h.prepare()
        const slot = h.owner.sessions.get(SESSION)!
        assert.equal(slot.ownerState.blockLabelHighWater, 7)
        assert.equal(slot.policy!.outputAuthority.nextCompressBlockId, 8)
        assert.deepEqual(slot.ownerState.importedCompanions, [1], "scope never erases owner-state provenance")
        const read = await readPolicyView(h.context, SESSION, slot, h.config, h.logger)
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
        const next = await readPolicyView(h.context, SESSION, slot, h.config, h.logger)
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
    const view: any = { rows: [{ id: "msg_plain", seq: 1 }, { id: "msg_h", seq: 2 }, { id: "msg_copy", seq: 3 }], records: [], commits: [] }
    const plain = { id: "msg_plain", type: "compaction", status: "completed", metadata: {} }
    const hand = { id: "msg_h", type: "compaction", status: "completed", metadata: { acf: { handover: { owner: "icm" } } } }
    const copy = { id: "msg_copy", type: "compaction", status: "completed", metadata: { acf: { handover: { owner: "icm" }, copyOf: "msg_h" } } }
    assert.equal(handoverBoundaryOf(view, [plain]), null)
    assert.equal(handoverBoundaryOf(view, [plain, hand, copy]), 2)
    assert.equal(handoverBoundaryOf(view, [{ ...hand, status: "running" }]), null)
    assert.equal(scopeToHandover(view, null), view)
    assert.deepEqual(scopeHandoverBodies(view, [plain, hand, copy], 2).map((body) => body.id), ["msg_h", "msg_copy"])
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
        await cold.prepare()
        const entry = cold.owner.sessions.get(SESSION)!
        assert.equal(entry.ownerState.compactionProcessedSeq, boundary)
        assert.equal(entry.ownerState.blockLabelHighWater, 7)
        assert.equal(entry.policy!.outputAuthority.nextCompressBlockId, 8)
        const read = await readPolicyView(cold.context, SESSION, entry, cold.config, cold.logger)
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
        for (let n = 0; n < 3; n++) { await h.prepare(); await h.drainAppliedJobs() }
        const after = (await h.core.domain.view(SESSION, { presented: false, bodies: true })).records
            .filter((entry) => ["old_input", "old_withholding"].includes(entry.id))
        assert.deepEqual(after, before)
        assert.equal(h.owner.sessions.get(SESSION)!.accounting!.withholdingIDs!.size, 0)
        assert.equal(h.owner.sessions.get(SESSION)!.accounting!.appliedIDs!.size, 0)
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
        const core = observeHandoverContext(h.context, (sessionID) => h.owner.setAside(sessionID, ICM_NOT_MANAGING))
        const handover = (await h.core.drive.handover())!
        const view = await core.view(SESSION, { presented: false })
        const boundary = await readHandoverBoundary(core, SESSION, view, true)
        assert.equal(boundary, handover.boundary.seq)
        if (via === "browse") assert.throws(() => rejectHandedOver(core, SESSION, view, boundary), /not managing this session now/)
        else {
            const result = await core.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [] })
            assert.equal(result.ok, false)
            if (!result.ok) assert.equal(commitRefusalMessage(result), ICM_NOT_MANAGING)
        }
        assert.equal(h.owner.sessions.has(SESSION), false, via)
        assert.equal(stale.policy, null, via)
        assert.equal(await h.core.drive.returned(), true)
        const returned = await core.view(SESSION, { presented: false })
        assert.doesNotThrow(() => rejectHandedOver(core, SESSION, returned, boundary))
      } finally { await h.close() }
    }
})

test("P2 W5 control: floor-window is busy/retry, never a handover", async () => {
    const core = createFake([], { sessionID: SESSION })
    let drops = 0
    const context = observeHandoverContext({ ...core.domain, commit: async () => ({ ok: false, rejected: [{ code: "floor-window" }] }) }, () => { drops++ })
    const result = await context.commit(SESSION, { base: 0, author: { kind: "operator" }, records: [] })
    assert.equal(drops, 0)
    if (!result.ok) assert.match(commitRefusalMessage(result), /busy.*retry/)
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
