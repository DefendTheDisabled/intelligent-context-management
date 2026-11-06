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
    /** C-6/C-7: installed by the v2 owner, never by the v1 entry. Each action gets a fresh raw view. */
    readPolicyView?: (sessionID: string) => Promise<Pick<Awaited<ReturnType<typeof import("../host/v2/policy-view").readPolicyView>>, "rawMessages" | "chronology" | "basis"> & { retainQueueBasis?: () => void }>
    /**
     * A resolved `effects` is the accounting kernel's valuation of the ACCEPTED application. It replaces
     * the prepared effects for the live install and the execute report; a void result leaves them in force.
     * `operator` authors `/icm sweep` (CP-ctx-074 B02, R-40): Core binds it to the newest durable row.
     */
    commitPolicyGraph?: (input: ({ authorMessageID: string; callID: string; operator?: never } |
        { operator: true; authorMessageID?: never; callID?: never }) & { sessionID: string; projected: SessionState;
        basis?: import("../host/v2/policy-view").PolicyBasis; effects: import("../state/types").AppliedEffectsRecord }) => Promise<void | {
            readonly effects: import("../state/types").AppliedEffectsRecord; beforeInstall?: () => void; installed?: () => void }>
}
