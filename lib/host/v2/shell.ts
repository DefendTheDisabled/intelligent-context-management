export interface ShellCoordinates {
    url: string
    token: string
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
}

/** TODO(C-15): Core's tool/session source union gates enrollment and IPC scope.
 * The foundation does not inject IPC credentials into any shell. */
export function shellMayReceiveIpc(_event: ShellEnvironmentEvent): boolean {
    return false
}

/** CP-ctx-074 S3; no stock fallback. */
export const MISSING_INVOKER_MESSAGE =
    "ICM could not authorize this command: no invoking native shell tool-call ID was received."

/** The identities only the native shell callback may set, after this hook. */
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

/** Location-scoped hook; only the native shell callback sets identities, after it. */
export function createShellEnvironment(
    coordinates: ShellCoordinates,
    mayReceive: (event: ShellEnvironmentEvent) => boolean = shellMayReceiveIpc,
    platform: NodeJS.Platform = process.platform,
    inherited: Record<string, string | undefined> = process.env,
) {
    return (event: ShellEnvironmentEvent): void => {
        // ICM injects no session or call ID on v2. Never inherit one from the service's
        // launch shell; the native shell callback (and S3) set the real values AFTER this hook.
        for (const key of shadowedIdentityKeys(event.env, inherited, platform)) event.env[key] = ""
        for (const key of ["ICM_IPC_URL", "ICM_IPC_TOKEN", "ICM_RUNTIME", "ICM_CLI"]) {
            delete event.env[key]
        }
        if (!mayReceive(event)) return
        event.env.ICM_IPC_URL = coordinates.url
        event.env.ICM_IPC_TOKEN = coordinates.token
        event.env.ICM_RUNTIME = coordinates.runtime
        event.env.ICM_CLI = coordinates.cli
        // Windows environment keys are case-insensitive; emitting both Path and
        // PATH can silently discard the shim. Never borrow a service-local PATH.
        const paths =
            platform === "win32"
                ? Object.keys(event.env).filter((key) => key.toLowerCase() === "path")
                : Object.keys(event.env).filter((key) => key === "PATH")
        const key = paths[0] ?? "PATH"
        const prior = event.env[key] ?? ""
        for (const duplicate of paths.slice(1)) delete event.env[duplicate]
        const separator = platform === "win32" ? ";" : ":"
        event.env[key] = coordinates.shim + (prior ? separator + prior : "")
    }
}
