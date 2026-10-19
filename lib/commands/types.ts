export interface CommandResult {
    success: boolean
    message: string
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
