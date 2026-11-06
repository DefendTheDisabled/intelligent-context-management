/**
 * Test fixture: write a v7 sidecar for the kept v1 loader and restore chain.
 *
 * The 3.x line has no runtime sidecar writer for an explicit candidate (CP-ctx-074 S-31): v1's
 * `saveCandidateSessionState` is removed with the native init-management fallback it served.
 * The v1 loader, decode/migration chain and `restoreFromPersistence` stay in `lib` for the M3
 * converter, and their suites need a sidecar on disk to read. This writes one with the real
 * serializer (`serializeCandidateV7`, which validates the candidate against `raw`) at the path
 * the loader reads (`getSessionFilePath`), through the same per-session queue the loader's own
 * publication uses, so ordering against a racing publication is unchanged.
 *
 * Same signature and boolean result as the removed writer: a candidate the serializer refuses
 * answers false and writes nothing.
 */
import { mkdir, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { randomUUID } from "node:crypto"
import type { Logger } from "../lib/logger"
import type { WithParts } from "../lib/state"
import { getSessionFilePath, withSessionPersistenceQueue } from "../lib/state/persistence"
import {
    serializeCandidateV7,
    type CandidateV7Envelope,
} from "../lib/state/output-authority-transaction-candidate"

export async function writeV7Sidecar(
    sessionId: string,
    candidate: CandidateV7Envelope,
    _logger: Pick<Logger, "error"> | unknown,
    raw: readonly WithParts[],
): Promise<boolean> {
    let bytes: Uint8Array
    try {
        bytes = serializeCandidateV7(candidate, raw)
    } catch {
        return false
    }
    return withSessionPersistenceQueue(sessionId, async () => {
        const path = getSessionFilePath(sessionId)
        await mkdir(dirname(path), { recursive: true })
        const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
        await writeFile(temp, bytes)
        await rename(temp, path)
    }).then(
        () => true,
        () => false,
    )
}
