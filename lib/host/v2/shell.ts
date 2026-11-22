import type { ShellSource } from "../../ipc-credential"

export interface ShellCoordinates {
    url: string
    /** CP-ctx-086 §2.3: the listener's credential for this shell's Core source. */
    mint(source: ShellSource): string | undefined
    runtime: string
    cli: string
    shim: string
}

export interface ShellEnvironmentEvent {
    env: Record<string, string | undefined>
    command?: string
    cwd?: string
    timeout?: number
    shell?: string
    readonly source?:
        | {
              readonly type: "tool"
              readonly sessionID: string
              readonly messageID: string
              readonly callID: string
          }
        | { readonly type: "session"; readonly sessionID: string; readonly messageID: string }
}

/** Core supplies the source before this hook. A location, command or inherited ID is
 * never session authority. PTYs do not reach this hook; other callers have no source. */
export function shellMayReceiveIpc(
    event: ShellEnvironmentEvent,
    enrolled: (sessionID: string) => boolean = () => false,
): boolean {
    const source = event.source
    if (!source || !source.sessionID || !source.messageID) return false
    if (source.type === "tool" && !source.callID) return false
    if (source.type !== "tool" && source.type !== "session") return false
    return enrolled(source.sessionID)
}

/** CP-ctx-074 S3; no stock fallback. */
export const MISSING_INVOKER_MESSAGE =
    "ICM could not authorize this command: no invoking native shell tool-call ID was received."

/** Clear every inherited invocation identity before installing source coordinates.
 * Only the native callback sets OPENCODE_SESSION_ID/OPENCODE_TOOL_CALL_ID. */
export const SHADOWED_IDENTITIES = [
    "OPENCODE_SESSION_ID",
    "OPENCODE_TOOL_CALL_ID",
    "ICM_SESSION_ID",
    "ICM_CALL_ID",
    "ICM_MESSAGE_ID",
    "ICM_SHELL_SOURCE",
] as const

/**
 * Every key to set to "" so no inherited identity reaches the child (CP-ctx-074 §2.5,
 * Revision 10). Deleting is not enough: the spawner later merges `process.env` under the
 * invocation's env (U `cross-spawn-spawner.ts:110-111`), so only an explicit "" wins. Windows
 * keys are case-insensitive, so every case-variant present in either source is shadowed too.
 */
export function shadowedIdentityKeys(
    env: Record<string, string | undefined>,
    inherited: Record<string, string | undefined>,
    platform: NodeJS.Platform,
): string[] {
    const keys = new Set<string>(SHADOWED_IDENTITIES)
    if (platform === "win32") {
        const names = new Set(SHADOWED_IDENTITIES.map((name) => name.toUpperCase()))
        for (const key of [...Object.keys(inherited), ...Object.keys(env)])
            if (names.has(key.toUpperCase())) keys.add(key)
    }
    return [...keys]
}

/** Location-scoped hook; only the native callback sets the native IDs, after it. */
export function createShellEnvironment(
    coordinates: ShellCoordinates,
    mayReceive: (event: ShellEnvironmentEvent) => boolean = shellMayReceiveIpc,
    platform: NodeJS.Platform = process.platform,
    inherited: Record<string, string | undefined> = process.env,
) {
    return (event: ShellEnvironmentEvent): void => {
        // Never inherit identities from the service's launch shell. ICM coordinates below
        // come from Core's source; the native callback sets its OPENCODE IDs after this hook.
        for (const key of shadowedIdentityKeys(event.env, inherited, platform)) event.env[key] = ""
        const coordinatesKeys = ["ICM_IPC_URL", "ICM_IPC_TOKEN", "ICM_RUNTIME", "ICM_CLI"]
        const reserved = new Set(coordinatesKeys)
        if (platform === "win32") {
            for (const key of [...Object.keys(inherited), ...Object.keys(event.env)])
                if (coordinatesKeys.includes(key.toUpperCase())) reserved.add(key)
        }
        // An empty value, unlike deletion, also shadows the spawner's inherited base.
        for (const key of reserved) event.env[key] = ""
        if (!shellMayReceiveIpc(event, () => true) || !mayReceive(event)) return
        const source = event.source!
        // CP-ctx-086 §2.3: a credential naming exactly this source. When the source cannot be
        // credentialed (oversized IDs), the shell launches without IPC rather than failing.
        const token = coordinates.mint(source)
        if (!token) return
        event.env.ICM_IPC_URL = coordinates.url
        event.env.ICM_IPC_TOKEN = token
        event.env.ICM_RUNTIME = coordinates.runtime
        event.env.ICM_CLI = coordinates.cli
        event.env.ICM_SESSION_ID = source.sessionID
        event.env.ICM_MESSAGE_ID = source.messageID
        event.env.ICM_SHELL_SOURCE = source.type
        if (source.type === "tool") event.env.ICM_CALL_ID = source.callID
        // Windows environment keys are case-insensitive; emitting both Path and
        // PATH can silently discard the shim. Never borrow a service-local PATH.
        const paths =
            platform === "win32"
                ? Object.keys(event.env).filter((key) => key.toLowerCase() === "path")
                : Object.keys(event.env).filter((key) => key === "PATH")
        const key = paths[0] ?? "PATH"
        const separator = platform === "win32" ? ";" : ":"
        // A service started from one of ICM's own shells inherits this shim already: prepend it once, not again.
        const prior = entriesWithoutShim(event.env[key], coordinates.shim, platform)
        for (const duplicate of paths.slice(1)) delete event.env[duplicate]
        event.env[key] = [coordinates.shim, ...prior].join(separator)
    }
}

/** The entries of `path` other than those naming `shim` itself, in their order; none for an unset or empty `path`.
 * Every other entry is kept exactly, empty ones included (on POSIX an empty entry is the current directory). An entry
 * names the shim when it is equal after removing trailing slashes; on Windows also after removing surrounding quotes,
 * with either slash and the drive letter in either case. Nothing else is folded: folder names are compared as written
 * (a folder can be case-sensitive on NTFS), so a differently spelled copy may stay, but no other folder is removed. */
export function entriesWithoutShim(path: string | undefined, shim: string, platform: NodeJS.Platform = process.platform): string[] {
    if (!path) return []
    const windows = platform === "win32"
    const canonical = (entry: string) => {
        let value = entry
        if (windows) {
            if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
            value = value.replace(/\//g, "\\").replace(/^[A-Z](?=:)/, (drive) => drive.toLowerCase())
        }
        return value.replace(windows ? /\\+$/ : /\/+$/, "") || value
    }
    const entries = path.split(windows ? ";" : ":")
    const own = canonical(shim)
    return own ? entries.filter((entry) => canonical(entry) !== own) : entries
}
