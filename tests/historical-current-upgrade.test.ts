import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile, readdir } from "node:fs/promises"
import fs from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { dirname, basename, join } from "node:path"
import { getSessionFilePath, loadAllSessionStats } from "../lib/state/persistence"
import { createSessionState, restoreFromPersistence } from "../lib/state/state"
import { normalizeHistoricalSidecarBytes } from "../lib/state/output-authority-transaction-candidate"
import { Logger } from "../lib/logger"
import { applyManagement } from "../lib/messages/apply-management"
import { defaultConfig } from "../lib/config"
import type { WithParts } from "../lib/state/types"
import { makePreCutoverOutputSidecar } from "./output-authority-fixtures"

const logger = new Logger(false)
for (const version of [0, 1, 2, 3, 4, 5]) test(`historical v${version} bytes upgrade atomically through current restore and restart`, async () => {
    const original = Buffer.from(JSON.stringify({
        ...(version ? { persistedVersion: version } : {}),
        ...makePreCutoverOutputSidecar({ toolIds: [], messageIds: [] }),
        compressSummaries: [], stats: { manageTokenCounter: 0, totalManageTokens: 12 },
        resetCount: 3, capacityManagementOccurred: true, resetNoticeShown: true,
        messageRefs: { retired: true }, accumulationCounter: 900,
    }))
    const normalized = normalizeHistoricalSidecarBytes(original, [])
    assert.equal(normalized.persistedVersion, 6)
    assert.equal(normalized.capacityManagementOccurred, version >= 5)
    const id = `historical-upgrade-${randomUUID()}`
    const path = getSessionFilePath(id)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, original)
    // Aggregate reads exercise the same historical normalization, but never publish it.
    const stats = await loadAllSessionStats(logger, async (requested) => {
        if (requested !== id) throw new Error("outside fixture evidence")
        return []
    })
    assert.equal(stats.sessionCount, 1)
    assert.equal(stats.totalTokens, 12)
    assert.deepEqual(await readFile(path), original)
    const state = createSessionState()
    assert.ok(await restoreFromPersistence(state, id, logger, []), state.persistedStateUnreadable ?? "restore refused")
    assert.equal(state.resetCount, 3)
    assert.equal(state.capacityManagementOccurred, version >= 5)
    const currentBytes = await readFile(path)
    assert.equal(JSON.parse(currentBytes.toString()).persistedVersion, 7)
    const backups = (await readdir(dirname(path))).filter((name) => name.startsWith(`${basename(path)}.`) && name.endsWith(".bak"))
    assert.equal(backups.length, 1)
    assert.deepEqual(await readFile(join(dirname(path), backups[0])), original)
    const restarted = createSessionState()
    assert.ok(await restoreFromPersistence(restarted, id, logger, []))
    assert.deepEqual(await readFile(path), currentBytes)
    assert.deepEqual(restarted.outputAuthority, state.outputAuthority)
})

for (const fault of ["backup", "changed-source", "future", "malformed"] as const) test(`historical current restore refuses ${fault} without partial installation`, async () => {
    const id = `historical-fault-${randomUUID()}`
    const path = getSessionFilePath(id)
    const valid = { persistedVersion: 3, ...makePreCutoverOutputSidecar({ toolIds: [], messageIds: [] }), compressSummaries: [], stats: { manageTokenCounter: 0, totalManageTokens: 23 }, resetCount: 9 }
    const original = Buffer.from(fault === "malformed" ? "{" : JSON.stringify({ ...valid, ...(fault === "future" ? { persistedVersion: 99 } : {}) }))
    const changed = Buffer.from(JSON.stringify({ ...valid, resetCount: 10 }))
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, original)
    const realWrite = fs.writeFile
    let faultReached = false
    fs.writeFile = async (...args: Parameters<typeof fs.writeFile>) => {
        if (String(args[0]).startsWith(`${path}.`) && String(args[0]).endsWith(".bak")) {
            faultReached = true
            if (fault === "backup") throw new Error("injected backup failure")
            await realWrite(...args)
            if (fault === "changed-source") await realWrite(path, changed)
            return
        }
        return realWrite(...args)
    }
    const state = createSessionState()
    try {
        syncBuiltinESMExports()
        if (fault === "backup" || fault === "changed-source") await assert.rejects(restoreFromPersistence(state, id, logger, []), /authority publication refused/)
        else assert.equal(await restoreFromPersistence(state, id, logger, []), null)
    } finally { fs.writeFile = realWrite; syncBuiltinESMExports() }
    assert.equal(state.resetCount, 0, "prepared metadata was not installed")
    assert.equal(state.outputAuthority.records.length, 0)
    assert.ok(state.persistedStateUnreadable)
    assert.deepEqual(await readFile(path), fault === "changed-source" ? changed : original)
    if (fault === "backup" || fault === "changed-source") assert.equal(faultReached, true)
    else assert.equal(faultReached, false, "bad source never reaches backup/publication")
})

test("v3 id-less summaries, omission floor and flat body appearance survive current restore", async () => {
    const id = `historical-body-${randomUUID()}`
    const raw = ["a", "b", "c"].map((name, i) => ({ info: { id: name, role: "assistant", time: { created: i + 1 } }, parts: [{ id: `p-${name}`, type: "tool", callID: `call-${name}`, tool: "read", state: { status: "completed", input: {}, output: `RAW-${name}`, title: "read", metadata: {}, time: { start: 1, end: 2 } } }] })) as unknown as WithParts[]
    raw.unshift({ info: { id: "user", sessionID: id, role: "user", time: { created: 0 }, agent: "test", model: { providerID: "test", modelID: "test" } }, parts: [{ id: "p-user", type: "text", text: "task" }] } as WithParts)
    const original = Buffer.from(JSON.stringify({ persistedVersion: 3,
        ...makePreCutoverOutputSidecar({ toolIds: ["call-c"], messageIds: ["a", "b"] }),
        compressSummaries: [{ anchorMessageId: "a", summary: "SUMMARY-A" }, { blockId: 1, anchorMessageId: "b", summary: "SUMMARY-B" }],
        stats: { manageTokenCounter: 0, totalManageTokens: 4 },
    }))
    const path = getSessionFilePath(id)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, original)
    const state = createSessionState()
    assert.ok(await restoreFromPersistence(state, id, logger, raw), state.persistedStateUnreadable ?? "refused")
    assert.deepEqual(state.outputAuthority.records.map((entry) => { assert.equal(entry.kind, "legacy-compress"); return entry.kind === "legacy-compress" ? entry.createdBlockId : null }), [2, 1])
    assert.deepEqual(state.outputAuthority.legacyCompressedMessageIds, ["a", "b"])
    assert.equal(state.outputAuthority.nextCompressBlockId, 3)
    const rendered = structuredClone(raw)
    applyManagement(state, logger, defaultConfig, rendered)
    const text = JSON.stringify(rendered)
    assert.ok(text.includes("SUMMARY-A") && text.includes("SUMMARY-B"), text)
    for (const name of ["a", "b", "c"]) assert.equal(text.includes(`RAW-${name}`), false)
    const restarted = createSessionState()
    assert.ok(await restoreFromPersistence(restarted, id, logger, raw))
    const replay = structuredClone(raw)
    applyManagement(restarted, logger, defaultConfig, replay)
    // Synthetic summary timestamps are request-local; stable IDs, roles and full parts are
    // the persisted-representation/restart contract, not the wall clock of each render.
    const modelBytes = (messages: WithParts[]) => messages.map((message) => ({ id: message.info.id, role: message.info.role, parts: message.parts }))
    assert.deepEqual(modelBytes(replay), modelBytes(rendered))
})
