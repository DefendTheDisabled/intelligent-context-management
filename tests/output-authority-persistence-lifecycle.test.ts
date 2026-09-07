import { describe, it } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { dirname } from "node:path"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import {
    PERSISTED_VERSION,
    deleteSessionState,
    fenceV6WritesAfterCandidatePublication,
    flushPendingPersistence,
    getSessionFilePath,
    loadSessionState,
    markPersistPending,
    saveSessionState,
    snapshotPersistedSessionState,
    withSessionPersistenceQueue,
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
            markPersistPending(state, "refusal-test")
            await flushPendingPersistence(state, logger, [])
            assert.equal(state.persistPending, true)
            assert.equal(state.persistFailedOutstanding, true)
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

    it("fenced flush is observable, reset does not release it, successful deletion does", async () => {
        const id = "ses_cp054_fence_lifecycle"
        const bytes = JSON.stringify({ persistedVersion: 7, evidence: "synthetic-new-authority" })
        await put(id, bytes)
        fenceV6WritesAfterCandidatePublication(id)
        const state = createSessionState()
        state.sessionId = id
        markPersistPending(state, "fenced-flush")
        const before = events.length
        await flushPendingPersistence(state, logger, [])
        assert.equal(state.persistPending, true)
        assert.equal(state.persistFailedOutstanding, true)
        assert.ok(events.slice(before).includes("Failed to save session state"))
        resetOnCompaction(state, logger)
        assert.equal(await saveSessionState(state, logger, []), false)
        assert.equal(await fs.readFile(getSessionFilePath(id), "utf8"), bytes)

        const other = createSessionState()
        other.sessionId = "ses_cp054_fence_other"
        assert.equal(await saveSessionState(other, logger, []), true, "fence is session-scoped")
        assert.equal(await deleteSessionState(id, logger), true)
        markPersistPending(state, "after-deletion")
        await flushPendingPersistence(state, logger, [])
        assert.equal(state.persistPending, false)
        assert.equal(state.persistFailedOutstanding, false)
        assert.equal((await loadSessionState(id, logger, []))?.persistedVersion, PERSISTED_VERSION)
    })

    it("failed deletion retains the fence", async () => {
        const id = "ses_cp054_delete_failure"
        const path = getSessionFilePath(id)
        await fs.mkdir(path, { recursive: true })
        await assert.rejects(
            loadSessionState(id, logger, []),
            PersistedStateError,
            "read failure is not absence",
        )
        fenceV6WritesAfterCandidatePublication(id)
        assert.equal(
            await deleteSessionState(id, logger),
            false,
            "file unlink cannot remove a directory",
        )
        const state = createSessionState()
        state.sessionId = id
        assert.equal(await saveSessionState(state, logger, []), false)
        assert.equal((await fs.stat(path)).isDirectory(), true)
    })

    it("deletion joins publication order and does not release a later session fence", async () => {
        const id = "ses_cp054_delete_order"
        let release!: () => void
        const blocked = new Promise<void>((resolve) => {
            release = resolve
        })
        const publication = withSessionPersistenceQueue(id, async () => {
            await blocked
            await put(id, "synthetic-published-bytes")
            fenceV6WritesAfterCandidatePublication(id)
        })
        const deletion = deleteSessionState(id, logger)
        const laterPublication = withSessionPersistenceQueue(id, async () => {
            await put(id, "synthetic-later-publication")
            fenceV6WritesAfterCandidatePublication(id)
        })
        release()
        await publication
        assert.equal(await deletion, true)
        await laterPublication
        const state = createSessionState()
        state.sessionId = id
        assert.equal(await saveSessionState(state, logger, []), false)
        assert.equal(
            await fs.readFile(getSessionFilePath(id), "utf8"),
            "synthetic-later-publication",
        )
    })
})
