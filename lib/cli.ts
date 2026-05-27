import { ICM_CLI_COMMANDS, ICM_CLI_MARKER } from "./commands/types.js"

const USAGE = `Usage: icm <command> [args]

Commands:
  init-management        Enter management phase
  promote <ref> [...]    Promote protected items for this management phase
  reset                  Initiate in-session reset`

interface IcmErrorBody {
    name?: string
    message?: string
}

function fail(message: string, exitCode = 1): never {
    console.error(message)
    process.exit(exitCode)
}

function requireEnv(name: string): string {
    const value = process.env[name]
    if (!value) {
        fail("ICM CLI unavailable in this session.")
    }
    return value
}

function getAuthHeader(): string | undefined {
    const password = process.env.OPENCODE_SERVER_PASSWORD
    if (!password) return undefined

    const username = process.env.OPENCODE_SERVER_USERNAME || "opencode"
    const token = Buffer.from(`${username}:${password}`).toString("base64")
    return `Basic ${token}`
}

function buildCommandArguments(args: string[]): string {
    return [ICM_CLI_MARKER, ...args].join(" ")
}

function buildCommandUrl(serverUrl: string, sessionId: string): string {
    const base = serverUrl.replace(/\/$/, "")
    return `${base}/session/${encodeURIComponent(sessionId)}/command`
}

async function readResponseBody(response: Response): Promise<IcmErrorBody & { raw: string }> {
    const raw = await response.text()
    if (!raw) return { raw }

    try {
        const parsed = JSON.parse(raw) as IcmErrorBody
        return { ...parsed, raw }
    } catch {
        return { raw, message: raw }
    }
}

function firstLine(text: string): string {
    return text.split(/\r?\n/, 1)[0] || text
}

async function main(): Promise<void> {
    const args = process.argv.slice(2)
    const subcommand = args[0]
    const validCommands = ICM_CLI_COMMANDS as readonly string[]

    if (!subcommand || !validCommands.includes(subcommand)) {
        fail(USAGE)
    }

    const sessionId = requireEnv("ICM_SESSION_ID")
    const serverUrl = requireEnv("ICM_SERVER_URL")
    const directory = requireEnv("ICM_DIRECTORY")

    const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "x-opencode-directory": encodeURIComponent(directory),
    }
    const authHeader = getAuthHeader()
    if (authHeader) {
        headers.Authorization = authHeader
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15_000)

    try {
        const response = await fetch(buildCommandUrl(serverUrl, sessionId), {
            method: "POST",
            headers,
            body: JSON.stringify({
                command: "icm",
                arguments: buildCommandArguments(args),
            }),
            signal: controller.signal,
        })

        const body = await readResponseBody(response)
        const message = body.message ?? body.raw

        if (response.status === 500 && message.includes("__ICM_")) {
            console.log("OK")
            return
        }

        if (response.status === 401 || response.status === 403) {
            fail("Server authentication required.")
        }

        if (!response.ok) {
            fail(firstLine(message || `ICM runtime returned HTTP ${response.status}.`))
        }

        fail("Unexpected response from ICM runtime.")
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
