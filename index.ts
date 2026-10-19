import type { Plugin } from "@opencode-ai/plugin"
import { dirname, join, delimiter } from "path"
import { fileURLToPath } from "url"
import { getConfig } from "./lib/config"
import { Logger } from "./lib/logger"
import { currentLogRoot } from "./lib/log-root"
import type { SessionState } from "./lib/state"
import {
    createChatMessageEnrollmentHandler,
    createDisabledAgentCompactionDiagnostic,
    normalizeDisabledAgentNames,
} from "./lib/enrollment"
import {
    createPruneTool,
    createDistillTool,
    createCompressTool,
    createExecuteTool,
} from "./lib/tools"
import {
    createChatMessageTransformHandler,
    createCommandExecuteHandler,
    createSystemPromptHandler,
    createTextCompleteHandler,
} from "./lib/hooks"
import { createSessionForkedHandler } from "./lib/fork"
import type { SessionForkInfo } from "./lib/fork"
import { createSessionDeletedHandler } from "./lib/session-delete"
import { createReadingProvenanceHandler } from "./lib/state/reading-provenance"
import { configureClientAuth, isSecureMode } from "./lib/auth"
import { createIcmIpcServer } from "./lib/ipc-server"
import { createResetCarrierHandler } from "./lib/messages/reset-carrier"
import { recommendCompactDelivery } from "./lib/request-mode"
import { installArchiveReader, runMaintenanceSweep } from "./lib/log-maintenance"
import { createOrdinaryCounterRegistry } from "./lib/accounting/registry"
import { LEGACY_BODY_COUNTER } from "./lib/accounting/legacy-body-counter"

type ShellEnvHook = (
    input: { cwd: string; sessionID?: string; callID?: string },
    output: { env: Record<string, string> },
) => Promise<void>

type PluginHooksWithShellEnv = Awaited<ReturnType<Plugin>> & {
    "shell.env"?: ShellEnvHook
    "experimental.session.forked"?: (input: SessionForkInfo) => Promise<void>
}

const plugin: Plugin = (async (ctx) => {
    const config = getConfig(ctx)

    if (!config.enabled) {
        return {}
    }

    // CP-ctx-072 D2/D3: resolve the process's one log root before the base Logger. An
    // unavailable root disables file logging, snapshots, the reader install and log
    // maintenance for this process (one stderr warning names why); ICM still loads.
    const logRoot = currentLogRoot()
    const logger = new Logger(config.debug, config.snapshots)
    const ordinaryCounters = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger,
    })
    const pluginDir = dirname(fileURLToPath(import.meta.url))
    const cliPath = join(pluginDir, "lib", "cli.js")
    const shimDir = join(pluginDir, "..", "bin")
    const runtimePath = process.execPath

    // Per-session state isolation: Map<sessionID, SessionState>
    // replaces singleton state for multi-session support.
    // All agents managed by default. Subagents in disabledAgents are exempt.
    const sessions = new Map<string, SessionState>()
    const disabledAgents = normalizeDisabledAgentNames(config.contextAwareness.disabledAgents)
    const diagnoseDisabledAgentsWithoutCompaction = createDisabledAgentCompactionDiagnostic(
        ctx.client,
        logger,
        disabledAgents,
    )

    /**
     * State resolver for tool factories. Tools call this with the sessionID
     * from their toolCtx to get the correct per-session state.
     * Throws if session is not in the Map — tools should only execute for
     * managed sessions where the Map entry was created by chat.message.
     * A missing entry indicates a hook ordering violation or internal bug.
     */
    const getState = (sessionID: string): SessionState => {
        const state = sessions.get(sessionID)
        if (!state) {
            logger
                .forSession(sessionID)
                .error("getState called for unknown session — this indicates a bug", {
                    sessionID,
                    managedSessions: [...sessions.keys()],
                })
            throw new Error(
                `ICM internal error: no session state for sessionID="${sessionID}". ` +
                    `Managed sessions: [${[...sessions.keys()].join(", ")}]`,
            )
        }
        return state
    }

    if (isSecureMode()) {
        configureClientAuth(ctx.client)
    }

    const ipcServer = createIcmIpcServer({
        client: ctx.client,
        sessions,
        config,
        logger,
    })

    logger.info("ICM initialized", {
        disabledAgents,
        ipcUrl: ipcServer.url,
    })

    // CP-044 C-21 (§5.5, D-U4): install the co-located archive reader exactly
    // once per process, at initialization, ordered BEFORE the sweeper and
    // deliberately NOT gated on `snapshots` — the trigger is the existence of a
    // reader-needing corpus, not the decision to keep writing to it. Called
    // fire-and-forget so initialization is not delayed; install failure is
    // non-fatal and logged once.
    //
    // CP-044 C-13 (§5.3): the sweeper is chained onto the installer's promise,
    // so an archive is never created without a reader beside it. Fire-and-forget
    // — plugin initialization returns without awaiting the sweep — and wrapped in
    // `.catch()` so a rejection cannot become an unhandled rejection (M-5).
    //
    // Deliberately NOT gated on `snapshots`: an existing corpus still needs
    // archiving and expiry after a user stops writing new snapshots. Debounce
    // returns in one file read on all but one start per `sweepIntervalHours`.
    //
    // CP-ctx-072 D3: neither runs when this process has no log root.
    if (logRoot.available) {
        void installArchiveReader(logger)
            .then(() =>
                runMaintenanceSweep({
                    logger,
                    retention: config.snapshotRetention,
                    // CP-ctx-071: the debug-log step rides the same sweep, lock and spacing.
                    dailyRetention: config.dailyLogRetention,
                }),
            )
            .catch((error: unknown) => {
                logger.error("ICM log maintenance sweep failed", {
                    error: error instanceof Error ? error.message : String(error),
                })
            })
    }

    return {
        "experimental.chat.system.transform": createSystemPromptHandler(
            sessions,
            logger,
            config,
            ctx.client,
            ordinaryCounters,
        ),

        "experimental.chat.messages.transform": createChatMessageTransformHandler(
            ctx.client,
            sessions,
            logger,
            config,
        ) as any,

        "chat.message": createChatMessageEnrollmentHandler(
            ctx.client,
            sessions,
            logger,
            config.contextAwareness,
            config.contextAwareness.disabledAgents,
            ordinaryCounters,
        ),

        "experimental.text.complete": createTextCompleteHandler(),

        "chat.params": createReadingProvenanceHandler(sessions),

        "experimental.session.forked": createSessionForkedHandler(ctx.client, sessions, logger),

        // CP-ctx-065 §6: reset's method rides the result of the `icm-cmd reset` call that starts
        // it. OpenCode awaits this hook after the tool's truncation and before storage.
        "tool.execute.after": createResetCarrierHandler(sessions, logger),

        // CP-008 §14: clean up ICM's per-session sidecar when OpenCode deletes a session.
        // Generic bus-event hook; returns immediately for every non-"session.deleted" event.
        event: createSessionDeletedHandler(sessions, logger),

        "command.execute.before": createCommandExecuteHandler(
            ctx.client,
            sessions,
            logger,
            config,
            ctx.directory,
            ordinaryCounters,
        ),

        "shell.env": async (
            input: { cwd: string; sessionID?: string; callID?: string },
            output: { env: Record<string, string> },
        ) => {
            if (!input.sessionID) return
            if (!sessions.has(input.sessionID)) return

            output.env.ICM_SESSION_ID = input.sessionID
            output.env.ICM_IPC_URL = ipcServer.url
            output.env.ICM_IPC_TOKEN = ipcServer.token
            output.env.ICM_RUNTIME = runtimePath
            output.env.ICM_CLI = cliPath

            // CP-038 §2.6 QF-2 / §3.7 — the invoker-boundary fence. `input.callID` is the
            // Bash tool-call ID that invoked this shell: OpenCode's Shell tool passes
            // `callID: ctx.callID` into the `shell.env` trigger, so ICM can hand the CLI a
            // name for its own invoking call and later prove that call still exists.
            //
            // Set only when present. The hook's own type marks `callID` optional, and an
            // absent value must stay absent rather than become an empty string that would
            // resolve to nothing while LOOKING like a boundary. The IPC server owns the
            // refusal, so a host that does not supply one fails authority-changing commands
            // there — with one truthful message — rather than being silently unfenced here.
            if (input.callID) {
                output.env.ICM_CALL_ID = input.callID
            }

            const existingPath = output.env.PATH ?? process.env.PATH ?? ""
            output.env.PATH = shimDir + delimiter + existingPath
        },

        tool: {
            ...(config.tools.distill.permission !== "deny" && {
                "extract-distill": createDistillTool({
                    client: ctx.client,
                    getState,
                    logger,
                    config,
                    workingDirectory: ctx.directory,
                }),
            }),
            ...(config.tools.compress.permission !== "deny" && {
                compress: createCompressTool({
                    client: ctx.client,
                    getState,
                    logger,
                    config,
                    workingDirectory: ctx.directory,
                }),
            }),
            ...(config.tools.prune.permission !== "deny" && {
                prune: createPruneTool({
                    client: ctx.client,
                    getState,
                    logger,
                    config,
                    workingDirectory: ctx.directory,
                }),
            }),
            ...((config.tools.distill.permission !== "deny" ||
                config.tools.compress.permission !== "deny" ||
                config.tools.prune.permission !== "deny") && {
                "execute-management": createExecuteTool({
                    client: ctx.client,
                    getState,
                    logger,
                    config,
                    workingDirectory: ctx.directory,
                }),
            }),
        },

        config: async (opencodeConfig: any) => {
            recommendCompactDelivery(opencodeConfig, config)
            // Capture OpenCode's resolved compaction reserve so computeUsableCapacity mirrors
            // isOverflow's ACTUAL reserve (CP-ICM-displaypct-input-ceiling DD-2 refinement).
            // Schema: config.compaction.reserved — number|undefined (config/config.ts:1189,
            // consumed compaction.ts:42). typeof guard at the `any` boundary; undefined stays
            // undefined so computeUsableCapacity falls back to min(COMPACTION_BUFFER, output),
            // and a configured 0 (zero reserve) is preserved via downstream `??`.
            const reserved = opencodeConfig?.compaction?.reserved
            config.compactionReserved = typeof reserved === "number" ? reserved : undefined
            const auto = opencodeConfig?.compaction?.auto
            config.compactionAuto = typeof auto === "boolean" ? auto : undefined
            await diagnoseDisabledAgentsWithoutCompaction(config.compactionAuto)

            if (config.commands.enabled) {
                opencodeConfig.command ??= {}
                opencodeConfig.command["icm"] = {
                    template: "",
                    description: "Show available ICM commands",
                }
            }

            // ICM tools are available to all agents. Internal agents (title gen,
            // summarizer) are filtered by H2 signature check and don't have Map entries.
            // Phase gating provides defense-in-depth for any unexpected tool calls.

            // Set tool permissions from ICM config
            const permission = opencodeConfig.permission ?? {}
            const executeEnabled =
                config.tools.distill.permission !== "deny" ||
                config.tools.compress.permission !== "deny" ||
                config.tools.prune.permission !== "deny"
            opencodeConfig.permission = {
                ...permission,
                "extract-distill": config.tools.distill.permission,
                compress: config.tools.compress.permission,
                prune: config.tools.prune.permission,
                ...(executeEnabled ? { "execute-management": "allow" } : {}),
            } as typeof permission
        },
    } satisfies PluginHooksWithShellEnv
}) satisfies Plugin

export default plugin
