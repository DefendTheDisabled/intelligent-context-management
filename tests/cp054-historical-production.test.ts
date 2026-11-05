import assert from "node:assert/strict"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { productionFixture, message, text, toolPart, observe, projectedForkAndCold as forkAndCold, RENDER_NOW } from "./cp054-production-fixture.js"
import { getSessionFilePath, saveSessionState } from "../lib/state/persistence.js"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { assignMessageRefs } from "./message-refs-fixture.js"
import { handlePromote } from "../lib/commands/promote.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { validateOutputAuthorityCandidateGraph } from "../lib/state/output-authority-candidate-graph.js"
import { CompressionGraphError } from "../lib/state/compress-journal.js"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression.js"

const oldRuns = new Map<string, unknown>()
function oldProducer(shape: string) {
    if (oldRuns.has(shape)) return structuredClone(oldRuns.get(shape)) as any
    const child = spawnSync(process.execPath, ["--import", "./tests/xdg-isolate.mjs", "--import", "tsx", "--import", "./tests/cp054-source-overlay.mjs", "./tests/cp054-v6-producer.ts", shape], {
        cwd: new URL("../", import.meta.url), env: { ...process.env, CP054_TEST_OVERLAY: "v6" },
        encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
    })
    assert.equal(child.status, 0, child.stderr)
    assert.match(child.stderr, /CP054 overlay v6: [1-9]\d* source module\(s\)/)
    const result = JSON.parse(child.stdout)
    oldRuns.set(shape, result)
    return structuredClone(result)
}

for (const shape of ["removed", "held", "message", "compound-degraded", "compound-exact"]) {
    test(`U-H: actual pinned-v6 ${shape} producer → old render/serialize → real v7 migration/cold load`, async () => {
        const old = oldProducer(shape)
        assert.equal(old.sidecar.persistedVersion, 6, "not a v7 result relabelled as old bytes")
        if (shape === "compound-exact") {
            assert.match(old.error, /preserve.*selected|preserve.*retained|retained.*preserve/i)
            assert.equal(old.sidecar.compressJournal.length, 0)
            // The known old producer defect has no successful operational exact history.
            // The separately named frozen valid bind-contract fixture remains necessary for
            // old compound exact grammar/ownership, and is not called operational evidence.
            return
        }
        assert.equal(old.error, undefined)
        assert.equal(old.sidecar.compressJournal[0].kind, shape === "compound-degraded" ? "legacy-compress" : "exact-compress")
        const f = productionFixture()
        f.raw = old.raw
        const path = getSessionFilePath(f.state.sessionId!)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, JSON.stringify(old.sidecar))
        assert.ok(await restoreFromPersistence(f.state, f.state.sessionId!, f.logger, f.raw))
        assert.equal(f.state.persistedStateUnreadable, null)
        assert.equal(f.state.outputAuthority.records[0].kind, shape === "compound-degraded" ? "legacy-compress" : "recorded-v6-exact-compress")
        assert.deepEqual(observe(f, f.raw).model, old.live, "independent actual old renderer, not two new projection helpers")
        const deadRaw = f.raw.filter((m) => m.info.id !== "execute-author")
        assert.deepEqual(observe(f, deadRaw).model, old.dead, "old flat appearance stays honest when its exact compression dies")
        const graph = structuredClone(f.state.outputAuthority)
        assert.equal(await saveSessionState(f.state, f.logger, f.raw), true)
        const cold = createSessionState()
        cold.sessionId = f.state.sessionId
        assert.ok(await restoreFromPersistence(cold, cold.sessionId!, f.logger, f.raw))
        assert.deepEqual(cold.outputAuthority, graph, "v7 restart is not a second migration or floor shift")
        const child = await forkAndCold({ ...f, state: cold }, f.raw)
        assert.equal(child.state.outputAuthority.records.length, graph.records.length)
        assert.equal(observe(child, child.raw).replay.activeBlocks.size, 1)
        const oldRecord = graph.records[0]
        const childRecord = child.state.outputAuthority.records[0]
        if (oldRecord.kind === "recorded-v6-exact-compress" && childRecord.kind === "recorded-v6-exact-compress") {
            assert.equal(childRecord.record.forkLineage[0].sourceRecordIntegrityFingerprint, oldRecord.record.recordIntegrityFingerprint)
            assert.deepEqual(childRecord.record.originProof, oldRecord.record.originProof)
        }
    })
}

async function mixedChain(middle: "exact" | "CB3" = "exact", last: "carry" | "replace" = "carry") {
    const old = oldProducer("held")
    assert.equal(old.error, undefined)
    const f = productionFixture()
    f.raw = old.raw
    for (const entry of f.raw) (entry.info as any).sessionID = f.state.sessionId
    f.config.tools.compress.protectedTools = ["task"]
    const path = getSessionFilePath(f.state.sessionId!)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify(old.sidecar))
    assert.ok(await restoreFromPersistence(f.state, f.state.sessionId!, f.logger, f.raw))
    // Story (b), exact, begins at the current side of the historical/current seam. The pinned
    // producer predates CP-ctx-053, while its tokenized execute reading can truthfully establish
    // current durable currency before the two new descendants are authored.
    f.accept("execute-author")
    for (const block of [2, 3]) {
        const source = `new-source-${block}`
        const author = `new-author-${block}`
        const executor = `new-executor-${block}`
        f.raw.push(message(source, block * 10, [text(`source-part-${block}`, "New source text ".repeat(50))]),
            message(author, block * 10 + 1, [toolPart(`new-compress-${block}`, "compress", "")]),
            message(executor, block * 10 + 2, [toolPart(`new-execute-${block}`, "execute-management", "")]))
        assignMessageRefs(f.state, f.raw)
        f.state.contextAwareness.managementPhaseActive = true
        await f.own(author)
        await f.own(executor)
        assert.deepEqual([...observe(f, f.raw).replay.activeBlocks.keys()], [block - 1], "the consumed block actually renders before invoking its public address")
        const replace = block === 3 && last === "replace"
        if (replace) assert.equal((await handlePromote({ client: f.context.client,
            state: f.state, config: f.config, logger: f.logger, sessionId: f.state.sessionId!,
            messages: f.raw, args: ["b2"],
        })).success, true)
        await createCompressTool(f.context).execute({ topic: "historical descendant", content: {
            startId: `b${block - 1}`, endId: f.ref(source),
            // RE-AIMED by CP-ctx-063 C1 — the carry marker moves to its own line. The axis here
            // is historical-record production across a real compress/execute chain; the replace
            // arm's bytes are unchanged.
            summary: `${replace ? "REPLACED " : `(b${block - 1})\n`}NEW DESCENDANT ${block}`,
        }, ...(replace ? { replace: ["b2"] } : {}) }, f.callContext(author, `new-compress-${block}`))
        await createExecuteTool(f.context).execute({}, f.callContext(
            executor,
            block === 2 && middle === "CB3" ? "unresolved-middle-call" : `new-execute-${block}`,
        ))
    }
    assert.deepEqual(f.state.outputAuthority.records.map((r) => r.kind), ["recorded-v6-exact-compress",
        middle === "exact" ? "exact-compress" : "legacy-compress", "exact-compress"])
    assert.equal(f.state.outputAuthority.nextCompressBlockId, 4)
    const [root, parent, descendant] = f.state.outputAuthority.records
    assert.ok(root.kind === "recorded-v6-exact-compress" && parent.kind !== "recorded-v6-exact-compress" && descendant.kind === "exact-compress")
    assert.ok(parent.consumedBlocks)
    assert.deepEqual(parent.consumedBlocks.map((e) => e.blockId), [1])
    assert.deepEqual(descendant.consumedBlocks.map((e) => e.blockId), [2], "CJ-1 consumes the direct edge only, for carry AND replace")
    assert.equal(descendant.storedSummary.includes("NEW DESCENDANT 2"), last === "carry")
    assert.ok(root.record.omittedMessageIds.every((id) => descendant.omittedMessageIds.includes(id)),
        "inherited omission is complete but is not a transitive consumption edge")
    return f
}

async function subjects(f: Awaited<ReturnType<typeof mixedChain>>) {
    const child = await forkAndCold(f, f.raw)
    return [{ ...f, prefix: "" }, { ...child, prefix: "child-" }]
}

async function coherent(subject: Awaited<ReturnType<typeof subjects>>[number], raw: typeof subject.raw, expected: number[]) {
    const before = structuredClone(subject.state.outputAuthority)
    const result = observe(subject, raw)
    assert.deepEqual([...result.replay.activeBlocks.keys()], expected)
    assert.equal(result.output("bodyBB"), observe(subject, subject.raw).output("bodyBB"),
        "the old migration barrier has no invented exact owner")
    assert.equal(result.body("bodyBB"), result.output("bodyBB"))
    assert.equal(await saveSessionState(subject.state, subject.logger, raw), true)
    const cold = createSessionState()
    cold.sessionId = subject.state.sessionId
    assert.ok(await restoreFromPersistence(cold, cold.sessionId!, subject.logger, raw))
    assert.deepEqual(cold.outputAuthority, before, "death changes replay, not durable history, floor or ownership")
    assert.deepEqual(observe({ ...subject, state: cold }, raw).model, result.model)
}

test("U-H: actual mixed historical/exact chain follows suffix undo through save/restart and pure fork projection", async () => {
    const f = await mixedChain()
    for (const subject of await subjects(f)) {
        await coherent(subject, subject.raw, [3])
        // Host cleanup is a suffix. In particular, losing b2's execute boundary here
        // also removes b3's producer; no independent middle-death expectation is implied.
        for (const [boundary, expected] of [["new-executor-3", [2]], ["new-executor-2", [1]], ["execute-author", []]] as const) {
            const index = subject.raw.findIndex((m) => m.info.id === `${subject.prefix}${boundary}`)
            assert.ok(index > 0)
            await coherent(subject, subject.raw.slice(0, index), [...expected])
        }
    }
})

test("U-H: coherent arbitrary boundary-only deaths old/child/both-new/all survive cold load and fork", async () => {
    const f = await mixedChain()
    for (const subject of await subjects(f)) for (const death of ["none", "old", "child", "both-new", "all"] as const) {
        // These are arbitrary host mutations (HTTP/part deletion), NOT suffix-undo claims.
        const remove = new Set([
            ...(["old", "all"].includes(death) ? [`${subject.prefix}execute-author`] : []),
            ...(["both-new", "all"].includes(death) ? [`${subject.prefix}new-executor-2`] : []),
            ...(["child", "both-new", "all"].includes(death) ? [`${subject.prefix}new-executor-3`] : []),
        ])
        await coherent(subject, subject.raw.filter((m) => !remove.has(m.info.id)),
            death === "all" ? [] : death === "both-new" ? [1] : death === "child" ? [2] : [3])
    }
})

for (const last of ["carry", "replace"] as const) test(`U-H: arbitrary exact middle loss (${last}) refuses graph/save/restart and retains all original evidence`, async () => {
    const f = await mixedChain("exact", last)
    for (const subject of await subjects(f)) {
        const raw = subject.raw.filter((m) => m.info.id !== `${subject.prefix}new-executor-2`)
        const authority = structuredClone(subject.state.outputAuthority)
        const disk = await readFile(getSessionFilePath(subject.state.sessionId!))
        const expected = `anchor ${subject.prefix}R1 is shared with active block b1 (block b3)`
        assert.throws(() => validateOutputAuthorityCandidateGraph(authority, buildRawMessageIndex(raw)), (error: unknown) => {
            assert.ok(error instanceof CompressionGraphError)
            assert.equal(error.blockId, 3)
            assert.equal(error.message, expected)
            return true
        })
        // saveSessionState catches serialization refusal and returns false, not a rejection.
        assert.equal(await saveSessionState(subject.state, subject.logger, raw), false)
        assert.ok(f.events.some((e) => e.message === "Failed to serialize session state" && e.fields.error === expected))
        assert.deepEqual(subject.state.outputAuthority, authority)
        assert.deepEqual(await readFile(getSessionFilePath(subject.state.sessionId!)), disk)
        const cold = createSessionState()
        cold.sessionId = subject.state.sessionId
        cold.stats.totalManageTokens = 7788
        const untouched = structuredClone(cold)
        assert.equal(await restoreFromPersistence(cold, cold.sessionId!, subject.logger, raw), null)
        assert.match(cold.persistedStateUnreadable!, /invalid or unreadable canonical saved state/)
        assert.deepEqual({ ...cold, persistedStateUnreadable: null }, untouched, "no partial live-state installation")
        assert.equal(await saveSessionState(cold, subject.logger, raw), false, "a refused restart cannot overwrite the evidence with empty authority")
        assert.deepEqual(await readFile(getSessionFilePath(subject.state.sessionId!)), disk)
        assert.deepEqual(subject.state.outputAuthority, authority)
    }
})

test("U-H F17: warm renderer suppresses colliding b3 to coherent b1 without rewriting canonical history", async () => {
    const f = await mixedChain()
    for (const subject of await subjects(f)) {
        const raw = subject.raw.filter((m) => m.info.id !== `${subject.prefix}new-executor-2`)
        const authority = structuredClone(subject.state.outputAuthority)
        const snapshot = deriveCurrentCompressionSnapshot(subject.state, raw)
        assert.deepEqual([...snapshot.view.activeBlocks.keys()], [1])
        assert.deepEqual([...snapshot.suppressedBlockIds], [3])
        assert.deepEqual(snapshot.suppressionEvents, [{ blockId: 3,
            reason: `anchor ${subject.prefix}R1 is shared with active block b1 (block b3)`, firstSighting: true }])
        const model = structuredClone(raw)
        const now = Date.now
        try { Date.now = () => RENDER_NOW; applyManagement(subject.state, subject.logger, subject.config, model) }
        finally { Date.now = now }
        const texts = model.flatMap((m) => m.parts.flatMap((p) => p.type === "text" ? [p.text] : []))
        assert.ok(texts.includes(snapshot.view.activeBlocks.get(1)!.summary))
        assert.equal(texts.some((value) => value.includes("NEW DESCENDANT 3")), false)
        assert.equal(subject.state.unrenderableBlocksWarned.has(3), true)
        assert.deepEqual(subject.state.outputAuthority, authority, "render-only suppression does not rewrite the stored graph")
        assert.throws(() => validateOutputAuthorityCandidateGraph(authority, buildRawMessageIndex(raw)), CompressionGraphError,
            "warm availability is not canonical save/restart acceptance")
    }
})

test("U-H: CB3 intermediate survives arbitrary boundary loss; exact descendant still has its own death", async () => {
    const f = await mixedChain("CB3")
    for (const subject of await subjects(f)) {
        const raw = subject.raw.filter((m) => m.info.id !== `${subject.prefix}new-executor-2`)
        await coherent(subject, raw, [3])
        assert.deepEqual([...deriveCurrentCompressionSnapshot(subject.state, raw).suppressedBlockIds], [])
        await coherent(subject, raw.filter((m) => m.info.id !== `${subject.prefix}new-executor-3`), [2])
        await coherent(subject, raw.filter((m) => m.info.id !== `${subject.prefix}new-executor-3` && m.info.id !== `${subject.prefix}execute-author`), [2])
    }
})
