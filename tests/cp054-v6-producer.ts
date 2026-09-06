import assert from "node:assert/strict"
import { productionFixture, RENDER_NOW } from "./cp054-production-fixture.js"
import { snapshotPersistedSessionState } from "../lib/state/persistence.js"
import { applyManagement } from "../lib/messages/apply-management.js"

// This child imports ALL lib modules through the pinned-v6 overlay, including the renderer and
// serializer. It never constructs an old compression record or assigns legacy output authority.
assert.equal(process.env.CP054_TEST_OVERLAY, "v6")
const shape = process.argv[2]
assert.ok(["removed", "held", "message", "compound-degraded", "compound-exact"].includes(shape))
const f = productionFixture()
if (shape === "held") {
    f.config.tools.compress.protectedTools = ["task"]
    const a = f.raw.find((m) => m.info.id === "P")!.parts[0]
    assert.equal(a.type, "tool")
    if (a.type === "tool") a.tool = "task"
}
const preserve = shape.startsWith("compound") ? [f.outputRef("keepAA")] : shape === "message" ? [f.ref("P")] : []
await f.compress(preserve)
let error: string | undefined
try { await f.execute(shape !== "compound-degraded") }
catch (caught) { error = String(caught) }
const render = (dead: boolean) => {
    const raw = structuredClone(f.raw.filter((m) => !dead || m.info.id !== "execute-author"))
    const now = Date.now
    try { Date.now = () => RENDER_NOW; applyManagement(f.state, f.logger, f.config, raw) }
    finally { Date.now = now }
    return raw
}
process.stdout.write(JSON.stringify({ shape, error, raw: f.raw, sidecar: snapshotPersistedSessionState(f.state), live: render(false), dead: render(true), events: f.events }))
