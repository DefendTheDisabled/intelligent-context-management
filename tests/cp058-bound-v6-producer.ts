import assert from "node:assert/strict"
import { productionFixture, RENDER_NOW } from "./cp054-production-fixture.js"
import { snapshotPersistedSessionState } from "../lib/state/persistence.js"
import { applyManagement } from "../lib/messages/apply-management.js"

/**
 * CP-ctx-058 L6c — §5.6 population (e)'s PRODUCER.
 *
 * Runs a real compress + real execute and prints what the build under it actually persisted. The
 * SAME script is run twice by the test: once under `cp058-bound-v6-overlay.mjs` (every `lib/**.ts`
 * served from Git at `aa4b993`, so bind stamps `BOUND_V6`) and once with no overlay at all (this
 * build, `BOUND_V7`). One script, two builds — so a difference in the output cannot come from the
 * harness differing between the arms.
 *
 * It constructs no compression record and assigns no output authority by hand; everything below
 * comes out of the public tools.
 */
const f = productionFixture()
await f.compress()
const executed: any = await f.execute()
assert.ok(!executed?.isError, `producer: execute failed — ${String(executed?.output ?? "")}`)

const records: any[] = f.state.outputAuthority.records as any
assert.equal(records.length, 1, "producer: exactly one compression record")

/**
 * The build's OWN live render, so the reader test can compare against what this build actually
 * presented rather than against a second projection helper on the current side.
 */
const render = () => {
    const raw = structuredClone(f.raw)
    const now = Date.now
    try {
        Date.now = () => RENDER_NOW
        applyManagement(f.state, f.logger, f.config, raw)
    } finally {
        Date.now = now
    }
    return raw
}

process.stdout.write(
    JSON.stringify({
        sessionId: f.state.sessionId,
        raw: f.raw,
        live: render(),
        sidecar: snapshotPersistedSessionState(f.state),
        records: records.map((r) => ({
            kind: r.kind,
            originProof: r.originProof,
            recordIntegrityFingerprint: r.recordIntegrityFingerprint,
            anchorMessageId: r.anchorMessageId,
        })),
    }),
)
