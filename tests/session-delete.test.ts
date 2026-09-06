import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import * as fs from "fs/promises"
import { existsSync } from "fs"
import { join } from "path"
import { tmpdir } from "os"
import { createSessionState } from "../lib/state/state.js"
import { snapshotPersistedSessionState } from "../lib/state/persistence.js"

const TEST_XDG = join(tmpdir(), `icm-session-delete-${process.pid}-${Date.now()}`)
const PLUGIN_DIR = join(TEST_XDG, "opencode", "storage", "plugin")
const ICM_DIR = join(PLUGIN_DIR, "icm")
const DCP_DIR = join(PLUGIN_DIR, "dcp")

let savePersistedSessionState: any
let deleteSessionState: any
let createSessionDeletedHandler: any

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {}, forSession() { return this } }

// Minimal persisted shape — savePersistedSessionState only JSON-serializes it and reads
// extractDistillReplacements defensively (?? {}), so this is enough to produce a real sidecar file.
function persistedState(): any {
    return snapshotPersistedSessionState(createSessionState())
}

function deletedEvent(id: string | undefined): any {
    return { event: { type: "session.deleted", properties: id === undefined ? {} : { info: { id } } } }
}

before(async () => {
    process.env.XDG_DATA_HOME = TEST_XDG
    ;({ savePersistedSessionState, deleteSessionState } = await import("../lib/state/persistence.js"))
    ;({ createSessionDeletedHandler } = await import("../lib/session-delete.js"))
})

after(async () => {
    await fs.rm(TEST_XDG, { recursive: true, force: true })
})

describe("ICM session deletion cleanup", () => {
    it("deleteSessionState removes an existing icm sidecar", async () => {
        assert.equal(await savePersistedSessionState("del-1", persistedState(), noopLogger, { raw: [] }), true)
        assert.equal(existsSync(join(ICM_DIR, "del-1.json")), true)

        const ok = await deleteSessionState("del-1", noopLogger)

        assert.equal(ok, true)
        assert.equal(existsSync(join(ICM_DIR, "del-1.json")), false)
    })

    it("deleteSessionState is a no-op returning true when no sidecar exists", async () => {
        const ok = await deleteSessionState("never-saved", noopLogger)
        assert.equal(ok, true)
    })

    it("deleteSessionState also removes a legacy dcp sidecar", async () => {
        await fs.mkdir(DCP_DIR, { recursive: true })
        const legacyPath = join(DCP_DIR, "legacy-1.json")
        await fs.writeFile(legacyPath, "{}", "utf-8")
        assert.equal(existsSync(legacyPath), true)

        const ok = await deleteSessionState("legacy-1", noopLogger)

        assert.equal(ok, true)
        assert.equal(existsSync(legacyPath), false)
    })

    it("handler ignores non-session.deleted events", async () => {
        assert.equal(await savePersistedSessionState("keep-1", persistedState(), noopLogger, { raw: [] }), true)
        const sessions = new Map<string, any>([["keep-1", { sessionId: "keep-1" }]])
        const handler = createSessionDeletedHandler(sessions, noopLogger)

        await handler({ event: { type: "session.updated", properties: { info: { id: "keep-1" } } } })

        assert.equal(sessions.has("keep-1"), true)
        assert.equal(existsSync(join(ICM_DIR, "keep-1.json")), true)
    })

    it("handler deletes the sidecar and drops the Map entry on session.deleted", async () => {
        assert.equal(await savePersistedSessionState("del-2", persistedState(), noopLogger, { raw: [] }), true)
        const sessions = new Map<string, any>([["del-2", { sessionId: "del-2" }]])
        const handler = createSessionDeletedHandler(sessions, noopLogger)

        await handler(deletedEvent("del-2"))

        assert.equal(sessions.has("del-2"), false)
        assert.equal(existsSync(join(ICM_DIR, "del-2.json")), false)
    })

    it("handler tolerates a missing properties.info.id (no throw, no-op)", async () => {
        const sessions = new Map<string, any>()
        const handler = createSessionDeletedHandler(sessions, noopLogger)

        await handler(deletedEvent(undefined))
        await handler({ event: { type: "session.deleted" } })

        assert.equal(sessions.size, 0)
    })

    it("refuses a path-unsafe session ID and does not delete outside the storage dir", async () => {
        await fs.mkdir(PLUGIN_DIR, { recursive: true })
        const outsidePath = join(PLUGIN_DIR, "evil.json")
        await fs.writeFile(outsidePath, "{}", "utf-8")

        const ok = await deleteSessionState("../evil", noopLogger)

        assert.equal(ok, false)
        assert.equal(existsSync(outsidePath), true)
    })

    it("cleans each session on its own event (parent + child arrive as separate events)", async () => {
        assert.equal(await savePersistedSessionState("parent-1", persistedState(), noopLogger, { raw: [] }), true)
        assert.equal(await savePersistedSessionState("child-1", persistedState(), noopLogger, { raw: [] }), true)
        const sessions = new Map<string, any>([
            ["parent-1", { sessionId: "parent-1" }],
            ["child-1", { sessionId: "child-1" }],
        ])
        const handler = createSessionDeletedHandler(sessions, noopLogger)

        await handler(deletedEvent("child-1"))
        await handler(deletedEvent("parent-1"))

        assert.equal(sessions.size, 0)
        assert.equal(existsSync(join(ICM_DIR, "parent-1.json")), false)
        assert.equal(existsSync(join(ICM_DIR, "child-1.json")), false)
    })
})
