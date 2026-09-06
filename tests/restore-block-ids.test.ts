import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import * as fs from "fs/promises"
import { join } from "path"
import { tmpdir } from "os"
import { createSessionState, restoreFromPersistence } from "../lib/state/state"
import type { WithParts } from "../lib/state/types"

/**
 * CP-038 §16 step 6 / EX-3 — restore-side duplicate block-ID PREVENTION.
 *
 * The defect this pins is an assignment that MANUFACTURES a collision, not a collision
 * already on disk. `loadSessionState` walked `compressSummaries` with a running maximum,
 * so `[{no blockId}, {blockId: 1}]` assigned `1` to the first record and left the second —
 * already `1` — untouched. Two records then held `b1`, and nothing downstream noticed:
 * load validation checks only that `anchorMessageId`/`summary` are strings.
 */

const TEST_XDG = join(tmpdir(), `icm-blockids-${process.pid}-${Date.now()}`)
const ICM_DIR = join(TEST_XDG, "opencode", "storage", "plugin", "icm")

let loadSessionState: any

const warnings: any[] = []
const captureLogger: any = {
    info() {},
    debug() {},
    error() {},
    warn(message: string, detail: unknown) {
        warnings.push({ message, detail })
    },
    forSession() {
        return this
    },
}

before(async () => {
    process.env.XDG_DATA_HOME = TEST_XDG
    await fs.mkdir(ICM_DIR, { recursive: true })
    ;({ loadSessionState } = await import("../lib/state/persistence.js"))
})

after(async () => {
    await fs.rm(TEST_XDG, { recursive: true, force: true })
})

/** Write a minimal valid v3 sidecar carrying exactly these summaries. */
async function writeSidecar(sessionId: string, summaries: unknown[]): Promise<void> {
    await fs.writeFile(
        join(ICM_DIR, `${sessionId}.json`),
        JSON.stringify({
            manage: { toolIds: [], messageIds: [] },
            stats: { manageTokenCounter: 0, totalManageTokens: 0 },
            compressSummaries: summaries,
            lastUpdated: new Date().toISOString(),
        }),
        "utf-8",
    )
}

const summary = (extra: Record<string, unknown>) => ({
    anchorMessageId: "m1",
    summary: "[Compressed conversation b?]",
    ...extra,
})

async function restoredBlockIds(sessionId: string, summaries: unknown[]): Promise<number[]> {
    // Distinct anchors isolate block-ID assignment from the separate active-anchor collision gate.
    const fixture = summaries.map((value, index) => {
        assert.ok(value && typeof value === "object")
        return { ...value, anchorMessageId: `m${index + 1}` }
    })
    await writeSidecar(sessionId, fixture)
    const raw = fixture.map((value, index) => ({ info: { id: value.anchorMessageId, role: "assistant", time: { created: index + 1 } }, parts: [{ id: `p${index + 1}`, type: "text", text: "original anchor" }] }))
    const state = await loadSessionState(sessionId, captureLogger, raw)
    assert.ok(state, "sidecar loaded")
    return state.graph.records.map((record: { createdBlockId: number }) => record.createdBlockId)
}

describe("CP-038 EX-3 — restore never manufactures a duplicate block ID", () => {
    it("THE DEFECT CASE: an id-less record before an explicit b1 does not collide with it", async () => {
        const ids = await restoredBlockIds("ex3-defect", [
            summary({}),
            summary({ blockId: 1 }),
        ])
        assert.equal(new Set(ids).size, ids.length, `assignment produced a duplicate: ${ids}`)
        assert.deepEqual(ids, [2, 1], "the explicit 1 is reserved first, so the gap-fill takes 2")
    })

    it("POSITIVE CONTROL: with nothing to collide with, assignment still starts at 1", async () => {
        // Without this, the case above could pass merely because assignment stopped working.
        assert.deepEqual(await restoredBlockIds("ex3-control", [summary({})]), [1])
    })

    it("fills gaps around reserved IDs rather than running past them", async () => {
        const ids = await restoredBlockIds("ex3-gaps", [
            summary({ blockId: 2 }),
            summary({}),
            summary({}),
        ])
        assert.deepEqual(ids, [2, 1, 3])
        assert.equal(new Set(ids).size, 3)
    })

    it("leaves an all-explicit set exactly as stored", async () => {
        assert.deepEqual(
            await restoredBlockIds("ex3-explicit", [
                summary({ blockId: 5 }),
                summary({ blockId: 3 }),
            ]),
            [5, 3],
        )
    })

    it("treats unusable id forms as absent and assigns them a free ID", async () => {
        // 0, negatives, non-integers and non-numbers cannot address a block, so each must be
        // filled rather than trusted — and none may collide with the reserved 1.
        const ids = await restoredBlockIds("ex3-forms", [
            summary({ blockId: 1 }),
            summary({ blockId: 0 }),
            summary({ blockId: -4 }),
            summary({ blockId: 2.5 }),
            summary({ blockId: "3" }),
        ])
        assert.equal(new Set(ids).size, ids.length, `unusable forms collided: ${ids}`)
        assert.equal(ids[0], 1)
        for (const id of ids) {
            assert.equal(Number.isInteger(id) && id > 0, true, `not a usable block id: ${id}`)
        }
    })

    it("surfaces duplicates already on disk instead of silently renumbering them", async () => {
        warnings.length = 0
        const id = "ex3-preexisting"
        await writeSidecar(id, [summary({ blockId: 1, anchorMessageId: "m1" }), summary({ blockId: 1, anchorMessageId: "m2" })])
        const path = join(ICM_DIR, `${id}.json`)
        const original = await fs.readFile(path)
        const raw = ["m1", "m2"].map((messageId, index) => ({ info: { id: messageId, role: "assistant", time: { created: index + 1 } }, parts: [{ id: `p${index}`, type: "text", text: "anchor" }] })) as unknown as WithParts[]
        await assert.rejects(loadSessionState(id, captureLogger, raw), /duplicate block id/i)
        const state = createSessionState()
        assert.equal(await restoreFromPersistence(state, id, captureLogger, raw), null)
        assert.ok(state.persistedStateUnreadable)
        assert.deepEqual(state.outputAuthority.records, [])
        assert.deepEqual(await fs.readFile(path), original, "refusal neither renumbers nor rewrites the original")
        // Deliberately NOT repaired: renumbering a record other persisted state may
        // reference would trade a visible collision for a silent mis-binding.
        const warned = warnings.find((w) => /duplicate block IDs/.test(w.message))
        assert.ok(warned, "the condition is reported rather than left to be inferred")
        assert.deepEqual(warned.detail.duplicateBlockIds, [1])
    })

    it("does not warn when assignment was clean", async () => {
        warnings.length = 0
        await restoredBlockIds("ex3-quiet", [summary({}), summary({ blockId: 1 })])
        assert.equal(
            warnings.some((w) => /duplicate block IDs/.test(w.message)),
            false,
            "a clean restore must not report duplicates",
        )
    })
})
