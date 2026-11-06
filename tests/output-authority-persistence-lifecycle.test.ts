import { describe, it } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { dirname } from "node:path"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import {
    PERSISTED_VERSION,
    getSessionFilePath,
    loadSessionState,
    snapshotPersistedSessionState,
} from "../lib/state/persistence.js"
import { PersistedStateError } from "../lib/state/migration.js"
import { saveSessionState } from "./v1-sidecar-save.js"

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
        it(`${name}: a refused restore keeps its bytes and refuses a snapshot`, async () => {
            const id = `ses_cp054_refusal_${name}`
            await put(id, bytes)
            await assert.rejects(loadSessionState(id, logger, []), PersistedStateError)
            const state = createSessionState()
            state.sessionId = id
            await restoreFromPersistence(state, id, logger, [])
            assert.ok(state.persistedStateUnreadable)
            assert.throws(() => snapshotPersistedSessionState(state), PersistedStateError)
            // v1 also refused to save it; 3.x has no sidecar save (necessity N1/N3).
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
    // `session-delete.ts`) were removed from the 3.x line; deletion's own cases retired with them.
    // RETIRED (v1-only, necessity N1/N3): "fenced save is observable..." tested the v6 fence against
    // v1's sidecar save, which left the 3.x line; canonical v1 keeps it.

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
