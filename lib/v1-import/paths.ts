// Author: Partner-Opus 2026-11-08T19:08-06:00
import { homedir } from "node:os"
import { join } from "node:path"

/** Default packet location, under the reading process's own data home (CP-ctx-074 §2.15).
 *  Resolved at call time so tests that set XDG_DATA_HOME are honoured, as persistence.ts does. */
export function v1ImportPacketPath(sessionID: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(sessionID)) throw new Error(`not a session ID: ${sessionID}`)
    return join(
        process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
        "opencode",
        "storage",
        "plugin",
        "icm",
        "v1-import",
        `${sessionID}.json`,
    )
}
