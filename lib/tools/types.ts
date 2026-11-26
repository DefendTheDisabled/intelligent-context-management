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
    /**
     * C-6/C-7: the v2 records bridge (`host/v2/records/tool-bridge.ts`), spread into every tool
     * context by `host/v2/activation-services.ts`. Each action gets a fresh raw view. Required:
     * the 3.x line has no v1 sidecar fallback (CP-ctx-074 S-31). `messages`, the presented view,
     * is read only by compress's user-only receipt counts.
     */
    readPolicyView: (sessionID: string) => Promise<Pick<Awaited<ReturnType<typeof import("../host/v2/policy-view").readPolicyView>>, "rawMessages" | "chronology" | "basis"> & Partial<Pick<Awaited<ReturnType<typeof import("../host/v2/policy-view").readPolicyView>>, "snapshot" | "messages">> & { retainQueueBasis(): void }>
    /**
     * A resolved `effects` is the accounting kernel's valuation of the ACCEPTED application. It replaces
     * the prepared effects for the live install and the execute report; a void result leaves them in force.
     * `operator` authors `/icm sweep` (CP-ctx-074 B02, R-40): Core binds it to the newest durable row.
     */
    commitPolicyGraph: (input: ({ authorMessageID: string; callID: string; operator?: never } |
        { operator: true; authorMessageID?: never; callID?: never }) & { sessionID: string; projected: SessionState;
        basis?: import("../host/v2/policy-view").PolicyBasis; effects: import("../state/types").AppliedEffectsRecord }) => Promise<void | {
            readonly effects: import("../state/types").AppliedEffectsRecord; beforeInstall?: () => void; installed?: () => void
            /** The install threw: leave the accepted application to recovery (never throws). */
            abandon?: () => void }>
    /**
     * CP-ctx-080 I-1/I-2: present only on a host with Core's instruction-refresh seam. Its presence registers
     * `execute-management`'s optional `refreshInstructions` argument; absent, the argument does not exist.
     */
    refreshInstructions?: import("../host/v2/instruction-refresh").InstructionRefresh
    /**
     * CP-ctx-094 C-2: stores one ICM event notice now, for the next model call, when the request that prepared the
     * invoking row (`messageID`) used stored delivery; otherwise it stores nothing. Never throws. The request
     * driver supplies it (`storeEventNotice`); absent, nothing is stored.
     */
    storeNotice?: (input: { sessionID: string; messageID: string; key: string; text: string }) => Promise<StoreNoticeOutcome>
}

/** `accepted`: Core holds the notice (a new row, or the copy it already held for that key). */
export type StoreNoticeOutcome = "accepted" | "refused" | "failed" | "skipped"
