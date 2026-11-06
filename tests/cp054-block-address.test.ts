import assert from "node:assert/strict"
import { test } from "node:test"
import { readFile } from "node:fs/promises"
import { productionFixture, message, text, toolPart, observe, cold } from "./cp054-production-fixture.js"
import { handlePromote } from "../lib/commands/promote.js"
import { createPruneTool, createCompressTool, createExecuteTool, SYNC_INPUT_CERTIFICATIONS } from "./kernel-tool-context.js"
import { computeLiveRemoved } from "../lib/tools/compress.js"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression.js"
import { getSessionFilePath } from "../lib/state/persistence.js"
import { blockGrantKey } from "../lib/messages/utils.js"
import { countTokens } from "../lib/token-utils.js"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import { saveSessionState } from "./v1-sidecar-save.js"

async function created() {
    const f = productionFixture()
    await f.compress()
    await f.execute()
    assert.equal(deriveCurrentCompressionSnapshot(f.state, f.raw).view.activeBlocks.has(1), true)
    f.raw.push(message("block-author", 20, [toolPart("block-prune", "prune", ""), toolPart("block-compress", "compress", "")]),
        message("block-executor", 21, [toolPart("block-execute", "execute-management", "")]))
    f.state.contextAwareness.managementPhaseActive = true
    return f
}
type Fixture = Awaited<ReturnType<typeof created>>
const promote = (f: Fixture, refs = ["b1"], messages = f.raw) => handlePromote({ client: f.context.client,
    state: f.state, config: f.config, logger: f.logger, sessionId: f.state.sessionId!, messages, args: refs })
const prune = (f: Fixture, refs = ["b1"]) => createPruneTool(f.context).execute({ ids: refs }, f.callContext("block-author", "block-prune"))
const execute = async (f: Fixture) => {
    await f.own("block-executor")
    return createExecuteTool(f.context).execute({}, f.callContext("block-executor", "block-execute"))
}
async function reload(f: Fixture) {
    assert.equal(await saveSessionState(f.state, f.logger, f.raw), true)
    const loaded = await cold(f)
    assert.deepEqual(loaded.state.compressSummaries, [], "real cold restore leaves the old scratch empty")
    Object.assign(f.state, loaded.state)
    f.state.contextAwareness.managementPhaseActive = true
}

for (const restart of [false, true]) test(`public block promote/prune after ${restart ? "cold restore" : "warm execute"}, no cache, persisted removal and undo`, async () => {
    const f = await created()
    if (restart) await reload(f)
    delete (f.state as any).compressSummaries
    const block = deriveCurrentCompressionSnapshot(f.state, f.raw).view.activeBlocks.get(1)!
    assert.ok(observe(f, f.raw).model.some((m) => m.parts.some((p) => p.type === "text" && p.text === block.summary)),
        "the addressed block's exact stored body actually renders")
    await assert.rejects(() => prune(f), /not eligible for management/)
    assert.equal(f.state.stagedOps.length, 0)
    assert.equal((await promote(f)).success, true)
    assert.deepEqual([...f.state.promotedCallIds], [blockGrantKey(1)])
    await prune(f)
    const op = f.state.stagedOps[0]
    assert.ok("blocks" in op)
    const blockTokens = countTokens(block.summary)
    // CP-ctx-058 L6b — `PrunedBlockTarget.tokens` was a {ordinary, legacy} pair and is now a
    // scalar. A SILENT site: an object literal inside a `deepEqual`, so neither tsc nor an
    // access-pattern census sweep reaches it.
    assert.deepEqual(op.blocks, [{ blockId: 1, anchorMessageId: block.anchorMessageId,
        tokens: blockTokens }])
    assert.equal(op.plannedDelta, countTokens(block.summary))
    await execute(f)
    assert.equal(f.state.outputAuthority.nextCompressBlockId, 3)
    assert.equal(deriveCurrentCompressionSnapshot(f.state, f.raw).view.activeBlocks.size, 0)
    await reload(f)
    assert.equal((await promote(f)).success, false, "a consumed producer is not an active block")
    f.raw = f.raw.filter((m) => m.info.id !== "block-executor")
    assert.equal(deriveCurrentCompressionSnapshot(f.state, f.raw).view.activeBlocks.has(1), true)
    await reload(f)
    assert.equal((await promote(f)).success, true, "undo survives another cold load and restores public reach")
})

for (const cause of ["dead", "consumed", "suppressed", "absent"] as const) test(`public block surfaces refuse ${cause} history despite stale scratch and allPromoted`, async () => {
    const f = await created()
    const stale = [...deriveCurrentCompressionSnapshot(f.state, f.raw).view.activeBlocks.values()]
    if (cause === "dead") f.raw = f.raw.filter((m) => m.info.id !== "execute-author")
    if (cause === "suppressed") f.raw = f.raw.filter((m) => m.info.id !== stale[0].anchorMessageId)
    if (cause === "absent") f.state.outputAuthority.records = []
    if (cause === "consumed") {
        f.state.allPromoted = true
        await prune(f)
        await execute(f)
    }
    await reload(f)
    f.state.compressSummaries = stale
    const graph = structuredClone(f.state.outputAuthority)
    assert.equal(deriveCurrentCompressionSnapshot(f.state, f.raw).view.activeBlocks.has(1), false)
    assert.match((await promote(f)).message, /no active compressed block/)
    assert.equal(f.state.promotedCallIds.has(blockGrantKey(1)), false)
    f.state.allPromoted = true
    await assert.rejects(() => prune(f), /no active compressed block/)
    await assert.rejects(() => createCompressTool(f.context).execute({ topic: "no ghost", content: {
        startId: "b1", endId: "b1", summary: "(b1) fresh synthesis",
    } }, f.callContext("block-author", "block-compress")), /b1 is not available/)
    assert.equal(f.state.stagedOps.length, 0)
    assert.deepEqual(f.state.outputAuthority, graph)
})

test("public block application rechecks fresh reach and refuses a target that died after staging", async () => {
    const f = await created()
    f.state.allPromoted = true
    await prune(f)
    const before = await readFile(getSessionFilePath(f.state.sessionId!))
    const graph = structuredClone(f.state.outputAuthority)
    f.raw = f.raw.filter((m) => m.info.id !== "execute-author")
    await assert.rejects(() => execute(f), { message: "Queued operation targets inactive compressed block b1; nothing applied." })
    assert.deepEqual(f.state.outputAuthority, graph)
    assert.equal(f.state.stagedOps.length, 1)
    assert.deepEqual(await readFile(getSessionFilePath(f.state.sessionId!)), before)
})

test("block valuation and allocation ignore a poisoned scratch array", async () => {
    const f = await created()
    const snapshot = deriveCurrentCompressionSnapshot(f.state, f.raw)
    const expected = countTokens(snapshot.view.activeBlocks.get(1)!.summary)
    f.state.compressSummaries = [{ blockId: 1, anchorMessageId: "R1", summary: "WRONG ".repeat(5000) },
        { blockId: 9000, anchorMessageId: "R2", summary: "ghost" }]
    assert.equal(computeLiveRemoved(f.state, f.config, f.raw, [], [1])?.consumedSummaryTokens, expected)
    assert.equal((await promote(f, ["b9000"])).success, false)
    f.state.allPromoted = true
    await prune(f)
    await execute(f)
    const removal = f.state.outputAuthority.records.at(-1)!
    assert.equal(removal.kind, "block-removal")
    assert.ok(removal.kind === "block-removal")
    assert.equal(removal.createdBlockId, 2, "durable namespace, not poisoned cache high-water")
    assert.equal(f.state.outputAuthority.nextCompressBlockId, 3)
})

test("block-only promote and prune batches each derive one certifying view from actual raw", async () => {
    const f = productionFixture()
    const summaries = Array.from({ length: 12 }, (_, i) => ({ blockId: i + 1, anchorMessageId: `anchor-${i}`, summary: `summary ${i}` }))
    seedCurrentLegacyBlocks(f.state, summaries)
    f.state.compressSummaries = []
    f.raw = [...summaries.map((s, i) => message(s.anchorMessageId, i, [text(`text-${i}`, "raw anchor")])),
        message("block-author", 20, [toolPart("block-prune", "prune", "")])]
    let snapshots = 0
    const warned = f.state.unrenderableBlocksWarned
    Object.defineProperty(f.state, "unrenderableBlocksWarned", { configurable: true, get() { snapshots++; return warned } })
    const refs = summaries.map((s) => `b${s.blockId}`)
    assert.equal((await promote(f, refs)).success, true)
    assert.equal(snapshots, 1, "one invocation-local certifying supplier, not one per block")
    snapshots = 0
    await prune(f, refs)
    assert.equal(snapshots, SYNC_INPUT_CERTIFICATIONS + 1, "prune reuses its pre-cache-sync view rather than replaying in the target loop")
    assert.equal("blocks" in f.state.stagedOps[0] && f.state.stagedOps[0].blocks.length, 12)
})
