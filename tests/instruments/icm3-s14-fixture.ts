import { createHash } from "node:crypto"
import type { SessionChanges } from "../../lib/host/v2/withholding-recovery"

/** Controlled S14 protocol double over the SAME Core fake rows. It retains hashes,
 * not bodies, and resets an obsolete cursor. This is consumer evidence, not a native
 * SQLite/change-log run or a claim about the host's latency. */
export function createS14Fixture(rows: () => Awaited<ReturnType<SessionChanges>>["entries"], observed = () => {}) {
    let cursor = "", serial = 0, previous = new Map<string, string>()
    const changes: SessionChanges = async (input) => {
        observed()
        const current = rows(), hashes = new Map(current.map(({ message }) => [message.id,
            createHash("sha256").update(JSON.stringify(message)).digest("hex")]))
        const reset = !cursor || input.after !== cursor || [...previous.keys()].some((id) => !hashes.has(id))
        const entries = reset ? current : current.filter(({ message }) => previous.get(message.id) !== hashes.get(message.id))
        previous = hashes; cursor = `fixture:${++serial}`
        return { revision: cursor, reset, entries }
    }
    return changes
}
