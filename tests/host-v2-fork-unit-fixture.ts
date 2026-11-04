import assert from "node:assert/strict"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { harness, id, row, model, usage, request } from "./host-v2-services-fixture"
import { createIcmV2Owner } from "../lib/host/v2/owner"
import { createIcmV2DriverServices } from "../lib/host/v2/driver-services"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { admitIcmV2Reading } from "../lib/host/v2/loaded-state"

/** C0 snapshot-fork + actual owner lifecycle/M1b reader, not a v1 custody emulator.
 * Reopening an anchor makes it uncopyable; Core must drop its WHOLE unit. No old
 * sidecar warning/cutoff is invented. R76 high-clock normalization/actual removal
 * credit remains covered by the two named R76 accounting-kernel tests. */
export async function witnessNativeForkUnit(reopened: boolean, verifyOwnBinding = true) {
    const h = await harness()
    let dispose: (() => Promise<void>) | undefined
    try {
        await h.prepare()
        const view = await h.core.domain.view(SESSION, { presented: false })
        const accepted = await h.core.domain.commit(SESSION, { base: view.revision, author: { kind: "operator" }, records: [
            { id: "whole_summary", kind: "carrier", anchor: id("body"), text: "retained synthesis",
                meta: { v: 2, kind: "legacy-compress", blockId: 1 } },
            { id: "whole_omit", kind: "omit", intervals: [{ lo: 2, hi: 2 }], unit: "whole_summary",
                meta: { v: 2, kind: "floor" } },
        ] })
        assert.equal(accepted.ok, true, JSON.stringify(accepted))
        if (reopened) h.core.drive.reopen(id("body"))
        const parentRecords = structuredClone((await h.core.domain.view(SESSION, { presented: false })).records)
        const sessionID = `ses_r47_whole_${reopened}` as typeof SESSION
        const fork = h.core.drive.fork({ sessionID, eventID: `evt_r47_whole_${reopened}`, through: h.reading.seq })
        assert.deepEqual((await h.core.domain.view(SESSION, { presented: false })).records, parentRecords,
            "the actual Core fork leaves its own parent authority untouched")
        const core = createFake([], { sessionID, snapshot: fork.snapshot })
        const logger: any = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return this } }
        let owner!: ReturnType<typeof createIcmV2Owner>
        const services = createIcmV2DriverServices({ context: core.domain, config: h.config, logger,
            ordinaryCounters: h.ordinaryCounters, getSlot: (id) => owner.sessions.get(id), applied() {}, queueDropped() {} })
        owner = createIcmV2Owner({ context: core.domain }, { config: h.config, reader: services.reader,
            isSubagent: async () => false, enrollmentReady: () => true,
            hooks: { preRender: services.preRender, project: services.accounting.project,
                floor: services.floor.floor, prepared: services.accounting.prepared },
            invalidatePlaceholders: services.invalidateSelection, queueDropped: services.queueDropped,
            log() {}, warn() {} })
        const registration = await owner.register()
        dispose = async () => { await registration.dispose(); services.dispose() }
        await owner.registration.hooks.lifecycle(fork.event)
        const read = async () => readPolicyView(core.domain, sessionID, owner.sessions.get(sessionID)!, h.config, logger)
        const warm = await read(), native = await core.domain.view(sessionID, { presented: false })
        assert.deepEqual(native.records.map((r) => r.id).sort(), reopened ? [] : ["whole_omit", "whole_summary"])
        assert.equal(warm.basis.history.graph.records.length, reopened ? 0 : 1, "no phantom partial graph")
        const inherited = (await core.domain.readings(sessionID, {})).find((r) => r.seq === h.reading.seq)!
        assert.ok(inherited, "the copied usage is present; absence would make unboundness vacuous")
        assert.equal(admitIcmV2Reading(native, inherited)!.revision, undefined)
        const graph = structuredClone(warm.basis.history.graph)
        owner.sessions.clear()
        await owner.registration.hooks.lifecycle({ type: "reconcile", sessionID })
        const cold = await read(), coldView = await core.domain.view(sessionID, { presented: false })
        assert.deepEqual(cold.basis.history.graph, graph, "empty-memory lifecycle reconstruction preserves the same graph")
        assert.equal(admitIcmV2Reading(coldView, inherited)!.revision, undefined)
        if (!verifyOwnBinding) return
        const ownSeq = core.drive.snapshot().clock + 1
        core.drive.append(row(ownSeq, "own_fork_reading", "assistant", { content: [{ type: "text", text: "own response" }], tokens: usage() }))
        await core.drive.prepared({ sessionID, assistantMessageID: id("own_fork_reading"), attempt: 0,
            revision: coldView.revision, boundary: model, request: request([]) })
        core.drive.reading({ assistantMessageID: id("own_fork_reading"), tokens: usage() })
        const own = (await core.domain.readings(sessionID, {})).find((r) => r.seq === ownSeq)!
        const latest = await core.domain.view(sessionID, { presented: false })
        assert.equal(admitIcmV2Reading(latest, own)!.revision, coldView.revision, "an actual child preparation earns its own binding")
    } finally { await dispose?.(); await h.close() }
}
