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
 * TODO(C-15): R-11/R-12 add ICM_MESSAGE_ID and ICM_SHELL_SOURCE from the tool/session
 * source union, with enrollment gating. No shell hook is registered by M1a.
 */
export function cliIdentity(
    env: NodeJS.ProcessEnv,
    host: CliHost = CLI_HOST,
): { sessionID?: string; callID?: string } {
    if (host === "v1") return { sessionID: env.ICM_SESSION_ID, callID: env.ICM_CALL_ID }
    return {
        sessionID: env.OPENCODE_SESSION_ID || undefined,
        callID: env.OPENCODE_TOOL_CALL_ID || undefined,
    }
}
