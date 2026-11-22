// Author: Partner-Opus 2026-11-08T19:08-06:00
/**
 * CP-ctx-074 §2.15 (M3d): extract one v1 session's ICM state into an import packet.
 *
 *   bun run scripts/v2/v1-import-extract.ts --session <id> [--db <v1 opencode.db>]
 *       [--sidecar <v1 sidecar json>] [--out <packet path>]
 *
 * Read-only on every v1 input: the database opens read-only and the sidecar is read as bytes;
 * a historical sidecar is upgraded in memory and never written back. The only write is the new
 * packet. Then, in the v2 session: `/icm import [<packet path>]` (dry run), and with `--apply`.
 */
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { extractV1Session } from "../../lib/v1-import/extract"
import { v1ImportPacketPath } from "../../lib/v1-import/paths"
import type { V1SessionRows } from "../../lib/v1-import/raw"

const args = new Map<string, string>()
for (let index = 2; index < process.argv.length; index += 2) args.set(process.argv[index], process.argv[index + 1] ?? "")
const sessionID = args.get("--session")
if (!sessionID) {
    console.error("usage: --session <id> [--db <v1 opencode.db>] [--sidecar <path>] [--out <packet path>]")
    process.exit(2)
}
const data = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
const db = args.get("--db") ?? join(data, "opencode", "opencode.db")
const sidecarPath = args.get("--sidecar") ?? join(data, "opencode", "storage", "plugin", "icm", `${sessionID}.json`)
const legacySidecar = join(dirname(sidecarPath), "..", "dcp", `${sessionID}.json`)
const out = args.get("--out") ?? v1ImportPacketPath(sessionID)

const database = new Database(db, { readonly: true })
process.on("exit", () => database.close(true))
const rows: V1SessionRows = {
    message: database
        .query("SELECT id, session_id, time_created, time_updated, data FROM message WHERE session_id = ?")
        .all(sessionID) as V1SessionRows["message"],
    part: database
        .query("SELECT id, message_id, session_id, time_created, time_updated, data FROM part WHERE session_id = ?")
        .all(sessionID) as V1SessionRows["part"],
}
database.close()
if (!rows.message.length) {
    console.error(`no v1 messages for ${sessionID} in ${db}`)
    process.exit(1)
}
const found = existsSync(sidecarPath) ? sidecarPath : existsSync(legacySidecar) ? legacySidecar : null
const packageVersion = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8")).version
const packet = await extractV1Session({
    sessionID,
    rows,
    sidecar: found ? { bytes: readFileSync(found), path: found } : null,
    icmVersion: `icm-3.x/${packageVersion}`,
})
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, JSON.stringify(packet, null, 2), { flag: "wx" })
console.log(JSON.stringify({
    packet: out,
    sidecar: found,
    sidecarVersion: packet.source.sidecarVersion,
    refusal: packet.refusal,
    labels: packet.labels.length,
    records: Array.isArray((packet.graph as any)?.records) ? (packet.graph as any).records.length : 0,
    residuals: packet.residuals,
}, null, 2))
