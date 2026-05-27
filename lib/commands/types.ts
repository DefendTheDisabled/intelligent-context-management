export interface CommandResult {
    success: boolean
    message: string
}

export const ICM_CLI_MARKER = "__icm_cli__"

export const ICM_CLI_COMMANDS = ["init-management", "promote", "reset"] as const
