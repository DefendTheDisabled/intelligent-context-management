export interface CommandResult {
    success: boolean
    message: string
}

export const ICM_CLI_COMMANDS = [
    "init-management",
    "promote",
    "reset",
    "queue-clear",
    "context-status",
] as const
