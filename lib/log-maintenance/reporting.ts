import type { Plugin } from "@opencode-ai/plugin"

/** CP-ctx-079: independent of ICM.debug; never fall back to the terminal. */
export function createMaintenanceReporter(client: Parameters<Plugin>[0]["client"]) {
    let lastError: string | undefined
    const remember = (error: unknown): void => {
        try {
            lastError = (
                error instanceof Error ? error.message : (JSON.stringify(error) ?? String(error))
            ).slice(0, 1000)
        } catch {
            lastError = "Host-log error could not be serialized"
        }
    }
    return {
        failure: () => lastError,
        channel(message: string): void {
            try {
                void client.app
                    .log({ body: { service: "icm.log-maintenance", level: "error", message } })
                    .then((result) => {
                        if (result.error !== undefined) remember(result.error)
                    })
                    .catch(remember)
            } catch (error) {
                remember(error)
            }
        },
    }
}

export type MaintenanceReporter = ReturnType<typeof createMaintenanceReporter>
