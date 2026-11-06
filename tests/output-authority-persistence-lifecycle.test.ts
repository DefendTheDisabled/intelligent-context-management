import { describe, it } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { dirname } from "node:path"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import {
    PERSISTED_VERSION,
    fenceV6WritesAfterCandidatePublication,
    getSessionFilePath,
    loadSessionState,
    saveSessionState,
    snapshotPersistedSessionState,
} from "../lib/state/persistence.js"
import { PersistedStateError } from "../lib/state/migration.js"
import { resetOnCompaction } from "../lib/state/utils.js"

const events: string[] = []
const logger: any = {
    info() {},
    debug() {},
    warn() {},
    error(message: string) {
        events.push(message)
    },
}

async function put(id: string, content: string): Promise<void> {
    assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1", "synthetic runner isolation required")
    const path = getSessionFilePath(id)
    await fs.mkdir(dirname(path), { recursive: true })
    await fs.writeFile(path, content)
}

describe("CP-ctx-054 Lane 6 persistence lifecycle prerequisites (no authority activation)", () => {
    for (const [name, bytes] of [
        ["malformed-json", '{"persistedVersion":'],
        ["invalid-envelope", "{}"],
        ["higher-version", JSON.stringify({ persistedVersion: PERSISTED_VERSION + 1 })],
    ]) {
        it(`${name}: refused restore cannot become an empty overwrite`, async () => {
            const id = `ses_cp054_refusal_${name}`
            await put(id, bytes)
            await assert.rejects(loadSessionState(id, logger, []), PersistedStateError)
            const state = createSessionState()
            state.sessionId = id
            await restoreFromPersistence(state, id, logger, [])
            assert.ok(state.persistedStateUnreadable)
            assert.throws(() => snapshotPersistedSessionState(state), PersistedStateError)
            assert.equal(await saveSessionState(state, logger, []), false)
            assert.equal(await fs.readFile(getSessionFilePath(id), "utf8"), bytes)
        })
    }

    it("actual absence permits a fresh save and subsequent strict load", async () => {
        const id = "ses_cp054_absence_control"
        assert.equal(await loadSessionState(id, logger, []), null)
        const state = createSessionState()
        state.sessionId = id
        assert.equal(await saveSessionState(state, logger, []), true)
        assert.equal((await loadSessionState(id, logger, []))?.persistedVersion, PERSISTED_VERSION)
    })

    // v1's coalesced flush (`flushPendingPersistence`) and session deletion (`deleteSessionState`,
    // `session-delete.ts`) were removed from the 3.x line. The fence and read-failure duties below
    // are asserted through the live writer; deletion's own cases retired with it.
    it("fenced save is observable, reset does not release it, and the fence is session-scoped", async () => {
        const id = "ses_cp054_fence_lifecycle"
        const bytes = JSON.stringify({ persistedVersion: 7, evidence: "synthetic-new-authority" })
        await put(id, bytes)
        fenceV6WritesAfterCandidatePublication(id)
        const state = createSessionState()
        state.sessionId = id
        const before = events.length
        assert.equal(await saveSessionState(state, logger, []), false)
        assert.ok(events.slice(before).includes("Failed to save session state"))
        resetOnCompaction(state, logger)
        assert.equal(await saveSessionState(state, logger, []), false)
        assert.equal(await fs.readFile(getSessionFilePath(id), "utf8"), bytes)

        const other = createSessionState()
        other.sessionId = "ses_cp054_fence_other"
        assert.equal(await saveSessionState(other, logger, []), true, "fence is session-scoped")
    })

    it("a read failure is not absence", async () => {
        const id = "ses_cp054_delete_failure"
        const path = getSessionFilePath(id)
        await fs.mkdir(path, { recursive: true })
        await assert.rejects(
            loadSessionState(id, logger, []),
            PersistedStateError,
            "read failure is not absence",
        )
        assert.equal((await fs.stat(path)).isDirectory(), true)
    })
})
