import type { Context } from "@opencode-v2/plugin"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { PluginConfig } from "../../config"
import { hostToolPermissions } from "../../config"
import type { Logger } from "../../logger"
import type { WithParts } from "../../state/types"
import {
    createPruneTool,
    createDistillTool,
    createCompressTool,
    createExecuteTool,
} from "../../tools"
import { createIcmIpcServer } from "../../ipc-server"
import { createOrdinaryCounterRegistry } from "../../accounting/registry"
import { LEGACY_BODY_COUNTER } from "../../accounting/legacy-body-counter"
import { setHostToolBinding, V2_HOST_BINDING } from "../tool-binding"
import type { NotificationSink, ToastMessage } from "../notifications"
import type { Activation } from "./activation"
import type { ContextDomain } from "./owner-contract"
import { FOUNDATION_OWNER, INACTIVE_REPORT, inactiveRegistrationReport, type loadContextRuntime } from "./capability"
import { assembleIcmV2Driver } from "./assembly"
import { createIcmV2DriverServices, type IcmV2ComposedDriverServices } from "./driver-services"
import { createIcmV2CommandServices } from "./command-services"
import { createActivationWarning, createOperatorOutput, createReceiptNote, runNativeCommand, sessionNoteWriter } from "./operator"
import { receiptTitle } from "../../ui/notification"
import { registerManagementTools } from "./tools"
import { createShellEnvironment, shellMayReceiveIpc } from "./shell"
import { appendNativeShellReset } from "./reset"
import { ICM_NOT_MANAGING } from "./handover"
import { registerTextCompletion, type TextCompletionHost } from "./text"
import { runNativeSweep, SWEEP_BEFORE_PREPARATION } from "./sweep"
import { createIcmImportCommand } from "./import-command"
import { createDailyLogMaintenanceReporter, startIcmV2Maintenance } from "./maintenance"
import { INSTRUCTION_REFRESH_ABSENT } from "./instruction-refresh"
import { createCommandExecuteHandler } from "../../hooks"

// Multiple Location activations share this semantic table. Restore only after the last
// operational activation drains; importing the module changes no binding.
let bindingUsers = 0
let restoreBinding: (() => void) | undefined
function acquireBinding() {
    if (bindingUsers++ === 0) restoreBinding = setHostToolBinding(V2_HOST_BINDING)
    let released = false
    return () => {
        if (released) return
        released = true
        if (--bindingUsers === 0) {
            restoreBinding?.()
            restoreBinding = undefined
        }
    }
}

/** Only methods retained tools/notifications consume. No v1 SDK, hydration or sidecar. */
export interface IcmV2KernelClient {
    notifications: NotificationSink
    session: {
        messages(input: { path: { id: string } }): Promise<WithParts[]>
        /** Present only where Core stores user-only notes (Q-AT); receipts then go to chat. */
        note?(input: { sessionID: string; title: string; body: string }): Promise<void>
        prompt(input: {
            path: { id: string }
            body: { parts: Array<{ type: string; text?: string; ignored?: boolean }> }
        }): Promise<void>
    }
    tui: { showToast(input: { body: ToastMessage }): Promise<void> }
}

/** One real owner registration, then native tools/IPC. Test injection replaces ONLY the
 * constructor, never an operational counter or no-op bridge in server.ts. */
export async function activateIcmV2Services(
    ctx: Context,
    options: {
        activation: Activation
        config: PluginConfig
        logger: Logger
        cli: string
        shim: string
        reportInactive(message: string): Promise<void>
        toast(body: ToastMessage): Promise<void>
        createServices?: typeof createIcmV2DriverServices
        loadRuntime?: typeof loadContextRuntime
        /** Test seam: replaces only the schedule's constructor. */
        startMaintenance?: typeof startIcmV2Maintenance
    },
) {
    const { activation, config, logger } = options
    let assembly: Awaited<ReturnType<typeof assembleIcmV2Driver>>
    let services: IcmV2ComposedDriverServices | undefined
    let output: Awaited<ReturnType<typeof createOperatorOutput>> | undefined
    let ipc: ReturnType<typeof createIcmIpcServer> | undefined
    let tools: Awaited<ReturnType<typeof registerManagementTools>> | undefined
    let shell: { dispose(): Promise<void> } | undefined
    // C-33: the reset-method append, S7 storage stripping and `/icm` registrations.
    const hooks: Array<{ dispose(): Promise<void> }> = []
    let decliningOwner: { dispose(): Promise<void> } | undefined
    let releaseBinding: (() => void) | undefined
    let closing: Promise<void> | undefined
    const dispose = () =>
        (closing ??= (async () => {
            activation.close()
            const errors: unknown[] = []
            for (const resource of [tools, shell, ...hooks]) {
                try {
                    await resource?.dispose()
                } catch (error) {
                    errors.push(error)
                }
            }
            try {
                ipc?.stop()
            } catch (error) {
                errors.push(error)
            }
            try {
                if (assembly) await assembly.dispose()
                else {
                    await decliningOwner?.dispose()
                    await activation.dispose()
                }
            } catch (error) {
                errors.push(error)
            } finally {
                releaseBinding?.()
                try {
                    await output?.dispose()
                } catch (error) {
                    errors.push(error)
                }
            }
            if (errors.length) throw errors[0]
        })())
    const context = (ctx as Context & { context?: ContextDomain }).context
    if (typeof context?.register !== "function") {
        try {
            await options.reportInactive(INACTIVE_REPORT)
        } finally {
            await dispose()
        }
        return { dispose }
    }
    try {
        if (!config.enabled) {
            // Deliberate registered decline, not a missing/failing owner. No labels,
            // runtime import, policy services, tools, IPC, model hooks or shell env.
            decliningOwner = await context.register(FOUNDATION_OWNER)
            return { dispose }
        }
        // CP-ctx-074 §2.8 (the director's Part 2 consumer ruling): native compaction is off in every session ICM
        // manages, whatever Core's capacity.auto says, so ICM's retained v1 boundary arithmetic takes its
        // compaction-off branch. `compactionAuto` is v1's runtime capture of OpenCode's `compaction.auto`; nothing
        // on v2 captures it, and unset reads as ON (shared-utils.ts getEffectiveInputBoundary). That put the status
        // headroom, the execute/queue "before model input limit" lines and the overflow directive's large-output
        // threshold on Core's compaction ceiling (850K at 1M) while the floor used the input window. Captured here,
        // in place on the one config object every v2 consumer holds (assembly, services, tools, IPC, commands),
        // as v1's hook populated it. Not a user key, a v1 path or a global configuration change.
        config.compactionAuto = false
        const ordinaryCounters = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger,
        })
        assembly = await assembleIcmV2Driver({ ...ctx, context }, activation, {
            config,
            logger,
            toast: options.toast,
            loadRuntime: options.loadRuntime,
            isSubagent: async (sessionID) => !!(await ctx.session.get({ sessionID })).parentID,
            services: (getSlot, context) => {
                services = (options.createServices ?? createIcmV2DriverServices)({
                    context,
                    getSlot,
                    config,
                    logger,
                    ordinaryCounters,
                    changes: (ctx.session as unknown as { changes?: import("./withholding-recovery").SessionChanges }).changes?.bind(ctx.session),
                    // Cost fix S2: Core's capture-only revision (Q-AO); absent on stock hosts, which keep full reads.
                    changesRevision: (ctx.session as unknown as { changesRevision?: import("./row-index").SessionChangesRevision }).changesRevision?.bind(ctx.session),
                    applied: (id, plan, revision, restoration) => {
                        // A kernel-only accounting adoption has no CP-077 plan to reconcile.
                        if (!plan || revision === undefined) return
                        if (!assembly)
                            throw new Error("ICM application reconciler is not installed")
                        assembly.appliedCalls.applied(id, plan, revision, restoration)
                    },
                    queueDropped: (sessionID, count) =>
                        logger
                            .forSession(sessionID)
                            .warn("Queue discarded on lifecycle reconciliation", { count }),
                })
                return services
            },
        })
        if (!assembly || !services) throw new Error("ICM operational services were not assembled")
        // CP-ctx-080 I-1: assembly's one detection gates the argument and the activation report below.
        const refreshInstructions = assembly.instructionRefresh
        releaseBinding = acquireBinding()
        output = await createOperatorOutput(ctx)
        // Q-AT: receipts and /icm reports stay in chat as user-only
        // notes. An older Core has no writer; its reports keep today's toast and dialog.
        const coreNote = sessionNoteWriter(ctx.session)
        const note = coreNote && createReceiptNote(coreNote, (sessionID, error) =>
            logger.forSession(sessionID).warn("ICM receipt note failed; the management action is unaffected", { error: String(error) }))
        if (!note) {
            logger.warn("ICM receipts use operator reports: this OpenCode build has no session.note")
            const warning = createActivationWarning(activation, options.toast,
                (error) => logger.error("ICM operator warning failed", { error: String(error) }))
            // An activation-time warning waits as config warnings do (config.ts:1394-1405), so the
            // TUI is there to show it; once per activation.
            activation.defer(() => void warning({
                title: "ICM",
                variant: "warning",
                duration: 7000,
                message: "This OpenCode build cannot keep ICM receipts in chat, so they appear as toasts and dialogs. Update OpenCode to keep them in chat.",
            }), 7000)
        }
        const { context: ownerContext } = assembly.owner
        const native = createIcmV2CommandServices({
            context: ownerContext,
            getSlot: (id) => assembly!.owner.sessions.get(id),
            config,
            logger,
            activation,
        })
        const client: IcmV2KernelClient = {
            notifications: output.notices,
            session: {
                messages: ({ path }) => native.readMessages(path.id),
                ...(note ? { note } : {}),
                // Retained ignored notification output is operator-only, not session input.
                prompt: async ({ path, body }) => {
                    if (body.parts.some((part) => part.type !== "text" || part.ignored !== true))
                        throw new Error("ICM operator report received non-notification content")
                    await output!.notices.report(
                        path.id,
                        body.parts.map((part) => part.text ?? "").join("\n"),
                    )
                },
            },
            tui: { showToast: ({ body }) => output!.notices.toast(null, body) },
        }
        const toolContext = {
            client,
            getState: (id: string) => services!.getState(id),
            config,
            logger,
            workingDirectory: ctx.location.directory,
            ...services.toolBridge,
            refreshInstructions,
            ...(assembly.staleStatus ? { withdrawStaleStatus: assembly.staleStatus } : {}),
        }
        const staging = {
            prune: { effect: config.tools.prune.permission, tool: createPruneTool(toolContext) },
            "extract-distill": { effect: config.tools.distill.permission, tool: createDistillTool(toolContext) },
            compress: { effect: config.tools.compress.permission, tool: createCompressTool(toolContext) },
        }
        const readStagingSibling = async (id: string, messageID: string, callID: string | undefined) => {
            if (!callID) return undefined
            const rows = await ownerContext.bodies(id as Session.ID, [messageID as SessionMessage.ID], { presented: false })
            const row = rows[0]
            if (rows.length !== 1 || row?.type !== "assistant" || row.id !== messageID) return undefined
            if (!row.content.some((part) => part.type === "tool" && part.executed !== true &&
                part.name === "execute-management" && part.id === callID)) return undefined
            // Core persists names before admitting the response's local calls. A sibling may
            // still be streaming or may have failed; admission must not depend on that race.
            return row.content.some((part) => part.type === "tool" && part.executed !== true && Object.hasOwn(staging, part.name))
        }
        tools = await registerManagementTools(
            ctx,
            {
                ...staging,
                "execute-management": {
                    effect: hostToolPermissions(config.tools)["execute-management"] ?? "deny",
                    tool: createExecuteTool(toolContext, readStagingSibling),
                },
            },
            () => !activation.closed,
            // v1's tools followed the lane's application and their row's transform (beforeTool).
            (id, work) => activation.track((async () => {
                await assembly!.driver.beforeTool(id as Session.ID)
                return work()
            })()),
        )
        // The live policy for one session, or nothing once this activation closes.
        const policyOf = (id: string) =>
            activation.closed ? undefined : assembly!.owner.sessions.get(id as Session.ID)?.policy ?? undefined
        hooks.push(await ctx.tool.hook("execute.after", (event) => {
            appendNativeShellReset(event, policyOf, logger)
        }))
        // S7 (CP-ctx-074 2.7): only this fork's Core produces `text.completed`; a host that
        // refuses the registration keeps Core's presentation stripping alone.
        try {
            hooks.push(await registerTextCompletion(ctx.session as unknown as TextCompletionHost,
                (id) => policyOf(id) !== undefined))
        } catch (error) {
            logger.warn("ICM storage stripping unavailable: text.completed not registered", { error: String(error) })
        }
        if (config.commands.enabled) {
            // A command report, not a session prompt: a user-only note in chat, as v1's chat
            // line was; on an older Core, the TUI's dialog.
            const commandClient = {
                session: {
                    ...(note ? { note } : {}),
                    prompt: async ({ path, body }: { path: { id: string }; body: { parts: Array<{ type: string; text?: string; ignored?: boolean }> } }) =>
                        output!.commands.report(path.id, body.parts.map((part) => part.text ?? "").join("\n")),
                },
            }
            const handler = createCommandExecuteHandler(
                {
                    client: commandClient,
                    getState: policyOf,
                restore: async (id) => {
                    if (activation.closed) return undefined
                    try {
                        return (await assembly!.owner.restoreForCommand(id as Session.ID))?.policy ?? undefined
                    } catch (error) {
                        // Core keeps a handed-over session's enrollment; its policy read refuses it.
                        if (error instanceof Error && error.message === ICM_NOT_MANAGING) return undefined
                        throw error
                    }
                },
                    readMessages: (id) => native.readMessages(id),
                    sweep: async (id, live, args) => !assembly!.owner.preparedHere(id as Session.ID)
                        ? SWEEP_BEFORE_PREPARATION : runNativeSweep({
                            sessionID: id,
                            live,
                            args,
                            config,
                            logger: logger.forSession(id),
                            workingDirectory: ctx.location.directory,
                            bridge: services!.toolBridge as Parameters<typeof runNativeSweep>[0]["bridge"],
                        }),
                    // M3d (CP-ctx-074 §2.15): ICM's own import gets no lifecycle callback (CP-097 R2).
                    importV1: createIcmImportCommand({
                        core: assembly.owner.context,
                        session: async (id) => {
                            const info = await ctx.session.get({ sessionID: id })
                            return { agent: info.agent, parentID: info.parentID }
                        },
                        config,
                        logger,
                        registry: async () => ordinaryCounters,
                        applied: (id) => {
                            assembly!.owner.setAside(id, "v1 import")
                            assembly!.appliedCalls.invalidate(id, "import")
                        },
                    }),
                },
                logger,
                config,
            )
            hooks.push(await ctx.command.transform((editor) =>
                editor.add({
                    name: "icm",
                    description: "Show available ICM commands",
                    execute: (invocation) =>
                        activation.closed
                            ? Promise.resolve()
                            : activation.track(runNativeCommand(handler, invocation.sessionID, invocation.prompt.text,
                                note
                                    ? (sessionID, text) => note({ sessionID, title: receiptTitle(text), body: text })
                                    : output!.commands.report)),
                })))
        }
        // D-1: v2 has no host log, so maintenance failures go to ICM's base daily log.
        const maintenanceReporter = createDailyLogMaintenanceReporter()
        ipc = createIcmIpcServer({
            client,
            config,
            logger,
            activation,
            maintenanceReporter,
            native,
            runSession: (_id, work) => activation.track(work()),
        })
        const env = createShellEnvironment(
            {
                url: ipc.url,
                mint: ipc.mint,
                runtime: process.execPath,
                cli: options.cli,
                shim: options.shim,
            },
            (event) =>
                shellMayReceiveIpc(event, (id) => {
                    const slot = assembly!.owner.sessions.get(id as Session.ID)
                    return !activation.closed && !!slot?.policy
                }),
        )
        shell = await ctx.shell.hook("create.before", env)
        // Last, so a failed setup never waits on a sweep it started (M3a, 2605 item 9).
        ;(options.startMaintenance ?? startIcmV2Maintenance)({ activation, config, logger, reporter: maintenanceReporter })
        // CP-ctx-080 I-1: an operational activation on an ACF host without the seam reports it once.
        if (!refreshInstructions) {
            logger.warn(INSTRUCTION_REFRESH_ABSENT)
            void createActivationWarning(activation, options.toast, (error) =>
                logger.error("ICM operator warning failed", { error: String(error) }),
            )({ title: "ICM", message: INSTRUCTION_REFRESH_ABSENT, variant: "warning" })
        }
        return { dispose, assembly, services, client, ipc }
    } catch (error) {
        await dispose().catch((cleanupError) =>
            logger.error("ICM setup cleanup failed", { error: String(cleanupError) }),
        )
        const message = inactiveRegistrationReport(error)
        if (message !== undefined) {
            await options.reportInactive(message)
            return { dispose }
        }
        throw error
    }
}
