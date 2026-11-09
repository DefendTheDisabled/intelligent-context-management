import assert from "node:assert/strict"
import type { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { eligibleFloorTail } from "./host-v2-c0-sessions"
import type { RegisterInput } from "../lib/host/v2/owner-contract"

/** Hold Core's REAL prepare-floor computation, before it returns any batch.
 * Public commits encounter the actual window; no rejection is injected. On
 * release, accepting nothing closes the window. The AP companion additionally
 * covers an accepted batch's re-render window through prepared. */
export async function holdFakeFloorWindow(
    core: ReturnType<typeof createFake>, registration: RegisterInput, sessionID = SESSION,
) {
    let entered!: () => void, release!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const waiting = new Promise<void>((resolve) => { release = resolve })
    const handle = await core.domain.register({ ...registration, hooks: { ...registration.hooks,
        floor: async () => { entered(); await waiting; return {} },
    } })
    const view = await core.domain.view(sessionID, { presented: false })
    const pending = core.drive.floor({ sessionID, revision: view.revision, mode: "prepare",
        projected: 1_000_000, tailSeq: Math.max(0, eligibleFloorTail(core.drive.snapshot().rows)) })
    await Promise.race([started, pending.then(() => { throw new Error("Core did not enter the held floor") })])
    const close = async () => {
        release()
        const result = await pending
        assert.equal(result.floor.accepted, "none")
    }
    return { close, async dispose() { try { await close() } finally { await handle.dispose() } } }
}
