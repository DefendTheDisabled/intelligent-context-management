import type { SessionState } from "../state"
import type { PluginConfig } from "../config"
import type { Logger } from "../logger"

export interface ManageToolContext {
    client: any
    /** Resolves the SessionState for a given session ID from the sessions Map */
    getState: (sessionID: string) => SessionState
    logger: Logger
    config: PluginConfig
    workingDirectory: string
}
