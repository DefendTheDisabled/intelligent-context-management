export interface CommandResult {
    success: boolean
    message: string
}

/** Native history already accepted by Core; installation assigns, never re-earns it. */
export interface CommandInstallation {
    readonly managementCycleCount: number
}

export const ICM_CLI_COMMANDS = [
    "init-management",
    "promote",
    "enumerate",
    "reset",
    "queue-clear",
    "context-status",
    // CP-ctx-071: operator log maintenance, not context management. Not in the system prompt.
    "log-sweep",
] as const

export function cliOnlyCommandMessage(subcommand: string): string {
    return subcommand === "log-sweep"
        ? "log-sweep is a CLI command for agents. Ask the agent to run `icm-cmd log-sweep`."
        : `${subcommand} is a CLI command for agents. Instruct the agent if you want management initiated.`
}
