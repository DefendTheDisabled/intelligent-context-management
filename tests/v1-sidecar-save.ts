/**
 * Test fixture: v1's sidecar save and its installing caller's compaction check, moved here unchanged
 * when the 3.x line dropped them.
 *
 * On 3.x nothing saves a v1 sidecar (CP-ctx-074 S-31; necessity N1/N3): v2 commits through
 * Core, and the last lib callers - v1's `handleSweepCommand` and its `checkSession` - are
 * removed. The v1 loader, decode/migration chain and `restoreFromPersistence` stay in `lib` for
 * the M3 converter, and suites of those (and of the live kernel they restore into) need a
 * sidecar on disk to read. This writes one exactly as v1 did: snapshot synchronously at call
 * time, serialize with the kept strict serializer, then write through the same per-session
 * queue the kept loader publication uses (DD-6 ordering), to a unique temp path renamed into
 * place. A refused snapshot answers false and writes nothing.
 *
 * One v1 behaviour is not reproduced: lib's v6 publication fence (`assertV6WriteAllowed`)
 * fenced v1's saves only, and this fixture cannot consult it; the save-vs-fence tests are
 * retired with the save side. `__setPhysicalWriteForTests` wraps this fixture's physical write,
 * as it wrapped v1's.
 */
import * as fs from "node:fs/promises"
import { existsSync } from "node:fs"
import { dirname } from "node:path"
import { randomUUID } from "node:crypto"
import type { Logger } from "../lib/logger"
import type { SessionState, WithParts } from "../lib/state/types"
import {
    PERSISTED_VERSION,
    getSessionFilePath,
    markPersistPending,
    snapshotPersistedSessionState,
    withSessionPersistenceQueue,
} from "../lib/state/persistence"
import { findLastCompactionTimestamp, resetOnCompaction } from "../lib/state/utils"
import { serializeCandidateV7 } from "../lib/state/output-authority-transaction-candidate"

type PhysicalWriteFn = (tmpPath: string, filePath: string, content: string) => Promise<void>
const defaultPhysicalWrite: PhysicalWriteFn = async (tmpPath, filePath, content) => {
    await fs.writeFile(tmpPath, content, "utf-8")
    await fs.rename(tmpPath, filePath)
}
let physicalWrite: PhysicalWriteFn = defaultPhysicalWrite
/** Install a wrapper around the physical temp-write+rename; null restores the default. */
export function __setPhysicalWriteForTests(fn: PhysicalWriteFn | null): void {
    physicalWrite = fn ?? defaultPhysicalWrite
}

/** v1's CP-ctx-072 F1 folder creation: only the `icm` leaf is created owner-only. */
async function ensureStorageDir(): Promise<void> {
    const dir = dirname(getSessionFilePath("_"))
    if (!existsSync(dir)) {
        await fs.mkdir(dirname(dir), { recursive: true })
        try {
            await fs.mkdir(dir, { mode: 0o700 })
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        }
    }
}

async function writeStateFile(
    sessionId: string,
    content: string,
    logger: Logger,
    byteLength: number,
    extractDistillEntries: number,
): Promise<void> {
    if (JSON.parse(content).persistedVersion !== PERSISTED_VERSION) {
        throw new Error("Current writer refuses non-v7 snapshots")
    }
    await ensureStorageDir()
    const filePath = getSessionFilePath(sessionId)
    const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
    await physicalWrite(tmpPath, filePath, content)
    logger.info("Saved session state to disk", {
        sessionId,
        bytes: byteLength,
        extractDistillEntries,
    })
}

/** v1's `saveSessionState`, unchanged apart from the fence noted above. */
export async function saveSessionState(
    sessionState: SessionState,
    logger: Logger,
    raw: readonly WithParts[],
    sessionName?: string,
): Promise<boolean> {
    if (!sessionState.sessionId) {
        return false
    }
    const sessionId = sessionState.sessionId
    let content: string
    let byteLength: number
    let extractDistillEntries: number
    try {
        const state = snapshotPersistedSessionState(sessionState, sessionName, logger)
        content = Buffer.from(serializeCandidateV7(state, raw)).toString("utf8")
        byteLength = Buffer.byteLength(content, "utf-8")
        extractDistillEntries = 0
    } catch (error: any) {
        logger.error("Failed to serialize session state", {
            sessionId,
            error: error?.message,
        })
        return false
    }
    return withSessionPersistenceQueue(sessionId, () =>
        writeStateFile(sessionId, content, logger, byteLength, extractDistillEntries),
    ).then(
        () => true,
        (error: any) => {
            logger.error("Failed to save session state", {
                sessionId,
                error: error?.message,
            })
            return false
        },
    )
}

/**
 * v1's `checkSession`, unchanged: the compaction check each v1 installing caller ran after
 * `restoreFromPersistence`, which the kept restore chain's `lastCompaction` seed is designed
 * against (`compaction-witness.ts`). 3.x resets through `lifecycle.ts` `resetCompactedPolicy`.
 */
export const checkSession = async (
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
): Promise<void> => {
    const lastCompactionTimestamp = findLastCompactionTimestamp(messages)
    if (lastCompactionTimestamp > state.lastCompaction) {
        state.lastCompaction = lastCompactionTimestamp
        resetOnCompaction(state, logger)
        logger.info("Detected compaction - reset stale state", {
            timestamp: lastCompactionTimestamp,
        })
        if (!(await saveSessionState(state, logger, messages))) {
            logger.error("Failed to persist reset state", { sessionId: state.sessionId })
            markPersistPending(state, "compaction-reset-save-failed")
        }
    }
}
