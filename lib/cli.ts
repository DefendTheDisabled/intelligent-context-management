import { fileURLToPath } from "node:url"
import { ICM_CLI_COMMANDS } from "./commands/types.js"
import { formatVersion, readVersionInfo } from "./commands/version.js"
import { cliIdentity } from "./host/cli-env.js"
import { LOOPBACK_FETCH_OPTIONS, bypassProxiesForLoopback, loopbackCommandUrl } from "./cli-transport.js"

const USAGE = `Usage: icm-cmd <command> [args]

Commands:
  init-management        Enter management phase
  promote <ref> [...]    Promote protected outputs for this management phase
  enumerate [class|msg]  Sizes, position and protection (management phase)
  queue-clear [tool]     Clear queued management operations
  context-status         Read current context figure and checkpoint distance
  reset                  Initiate in-session reset
  log-sweep [--status]   Compress and expire ICM's logs now, or report the last sweep
  version                Show ICM's version, source commit and host pin`

interface IpcResponse {
    success: boolean
    message: string
}

function fail(message: string): never {
    console.error(message)
    process.exit(1)
}

function requireEnv(name: string): string {
    const value = process.env[name]
    if (!value) {
        fail("ICM CLI unavailable in this session.")
    }
    return value
}

async function readIpcResponse(response: Response): Promise<IpcResponse> {
    try {
        const parsed = (await response.json()) as Partial<IpcResponse>
        if (typeof parsed.success === "boolean" && typeof parsed.message === "string") {
            return parsed as IpcResponse
        }
        return { success: false, message: "Invalid response; outcome unknown." }
    } catch {
        return { success: false, message: "Invalid response; outcome unknown." }
    }
}

async function main(): Promise<void> {
    const args = process.argv.slice(2)
    const command = args[0]
    const commandArgs = args.slice(1)
    const validCommands = ICM_CLI_COMMANDS as readonly string[]

    // Answered here, not by the IPC server: it needs no session (lib/commands/version.ts).
    if (command === "version") {
        console.log(formatVersion(readVersionInfo(fileURLToPath(import.meta.url))))
        return
    }

    if (!command || !validCommands.includes(command)) {
        fail(USAGE)
    }

    // Only ICM's own listener receives the token: refuse any other address before attaching it.
    const commandUrl =
        loopbackCommandUrl(requireEnv("ICM_IPC_URL")) ?? fail("ICM CLI unavailable in this session.")
    const ipcToken = requireEnv("ICM_IPC_TOKEN")
    const identity = cliIdentity(process.env)
    const sessionId = identity.sessionID || fail("ICM CLI unavailable in this session.")

    // CP-038 §2.6 QF-2 — forward the invoking Bash tool-call ID so the server can validate
    // the invoker boundary against raw storage before mutating anything.
    //
    // Read, never required. `requireEnv` would fail HERE with the generic "ICM CLI
    // unavailable in this session", which is the wrong error for two of the five commands:
    // `context-status` is a pure read and is deliberately unfenced (§5.1 gating "none"), and
    // an authority command missing its boundary deserves the server's specific refusal
    // rather than a client-side message that names no cause. Single-homing the decision on
    // the server also keeps the client from having to know which commands are authority
    // changing.
    const invokerCallId = identity.callID

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5_000)

    bypassProxiesForLoopback()
    try {
        const response = await fetch(commandUrl, {
            ...LOOPBACK_FETCH_OPTIONS,
            method: "POST",
            headers: {
                Authorization: `Bearer ${ipcToken}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                command,
                args: commandArgs,
                sessionId,
                ...(invokerCallId ? { invokerCallId } : {}),
                ...(identity.messageID ? { messageID: identity.messageID } : {}),
                ...(identity.shellSource ? { shellSource: identity.shellSource } : {}),
            }),
            signal: controller.signal,
        })

        const result = await readIpcResponse(response)

        if (response.status === 401) {
            fail(result.message || "Authentication failed.")
        }

        if (!response.ok || !result.success) {
            fail(result.message)
        }

        console.log(result.message)
    } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
            fail("ICM command timed out; outcome unknown.")
        }
        const message = error instanceof Error ? error.message : String(error)
        fail(`ICM CLI request failed (${message}); outcome unknown.`)
    } finally {
        clearTimeout(timeout)
    }
}

main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    fail(`ICM CLI failed: ${message}`)
})
