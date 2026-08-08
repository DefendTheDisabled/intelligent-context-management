import { ICM_CLI_COMMANDS } from "./commands/types.js"

const USAGE = `Usage: icm-cmd <command> [args]

Commands:
  init-management        Enter management phase
  promote <ref> [...]    Promote protected outputs for this management phase
  queue-clear [tool]     Clear queued management operations
  context-status         Read current context figure and checkpoint distance
  reset                  Initiate in-session reset`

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

function buildCommandUrl(ipcUrl: string): string {
    return `${ipcUrl.replace(/\/$/, "")}/command`
}

async function readIpcResponse(response: Response): Promise<IpcResponse> {
    try {
        const parsed = (await response.json()) as Partial<IpcResponse>
        if (typeof parsed.success === "boolean" && typeof parsed.message === "string") {
            return parsed as IpcResponse
        }
        return { success: false, message: "Invalid response from ICM runtime." }
    } catch {
        return { success: false, message: "Invalid response from ICM runtime." }
    }
}

async function main(): Promise<void> {
    const args = process.argv.slice(2)
    const command = args[0]
    const commandArgs = args.slice(1)
    const validCommands = ICM_CLI_COMMANDS as readonly string[]

    if (!command || !validCommands.includes(command)) {
        fail(USAGE)
    }

    const ipcUrl = requireEnv("ICM_IPC_URL")
    const ipcToken = requireEnv("ICM_IPC_TOKEN")
    const sessionId = requireEnv("ICM_SESSION_ID")

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5_000)

    try {
        const response = await fetch(buildCommandUrl(ipcUrl), {
            method: "POST",
            headers: {
                Authorization: `Bearer ${ipcToken}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                command,
                args: commandArgs,
                sessionId,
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
            fail("ICM runtime unavailable.")
        }
        const message = error instanceof Error ? error.message : String(error)
        fail(`ICM runtime unavailable: ${message}`)
    } finally {
        clearTimeout(timeout)
    }
}

main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    fail(`ICM CLI failed: ${message}`)
})
