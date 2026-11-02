/**
 * Which host produced the CLI's environment. The v2 packet build defines
 * `__ICM_CLI_HOST__` as `"v2"` (scripts/v2/build.ts); every other build is the v1 CLI.
 */
declare const __ICM_CLI_HOST__: string | undefined
export type CliHost = "v1" | "v2"
export const CLI_HOST: CliHost =
    typeof __ICM_CLI_HOST__ !== "undefined" && __ICM_CLI_HOST__ === "v2" ? "v2" : "v1"

/**
 * v1: ICM's own `shell.env` injection supplies both names.
 * v2: this utility reads the host's session and S3 tool-call IDs; empty means absent.
 * The user ! shell has no native tool callback: only an explicit session source
 * may use the session coordinate injected by ICM's source-gated hook.
 */
export function cliIdentity(
    env: NodeJS.ProcessEnv,
    host: CliHost = CLI_HOST,
): { sessionID?: string; callID?: string; messageID?: string; shellSource?: "tool" | "session" } {
    if (host === "v1") return { sessionID: env.ICM_SESSION_ID, callID: env.ICM_CALL_ID }
    const source = env.ICM_SHELL_SOURCE
    const shellSource = source === "tool" || source === "session" ? source : undefined
    const sessionID = shellSource === "session" ? env.ICM_SESSION_ID : env.OPENCODE_SESSION_ID
    const mismatch =
        shellSource === "tool" && env.ICM_SESSION_ID && env.ICM_SESSION_ID !== sessionID
    return {
        sessionID: mismatch ? undefined : sessionID || undefined,
        callID: env.OPENCODE_TOOL_CALL_ID || undefined,
        ...(env.ICM_MESSAGE_ID ? { messageID: env.ICM_MESSAGE_ID } : {}),
        ...(shellSource ? { shellSource } : {}),
    }
}
