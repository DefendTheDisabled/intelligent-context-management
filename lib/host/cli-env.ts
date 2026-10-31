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
 * v2 (CP-ctx-074 §2.5, Revision 10): ICM injects no identity. The session comes only from
 * the native shell's `OPENCODE_SESSION_ID`, the call only from S3's `OPENCODE_TOOL_CALL_ID`.
 * `create.before` shadows inherited values with "", so empty means absent.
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
