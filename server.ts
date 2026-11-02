import type { Plugin } from "@opencode-v2/plugin"
import { getConfig } from "./lib/config"
import { Activation } from "./lib/host/v2/activation"
import { createOperatorOutput, createActivationWarning } from "./lib/host/v2/operator"
import { activateIcmV2Services } from "./lib/host/v2/activation-services"
import { Logger } from "./lib/logger"
import { fileURLToPath } from "node:url"
import type { ToastMessage } from "./lib/host/notifications"

// Credential-free packet qualification, with no activation or session creation.
export { loadO200kBodyCounter } from "./lib/accounting/o200k-body-counter"
export { loadClaudeUtokV5OpusCounter } from "./lib/accounting/claude-utok-all-family"

/** CP-ctx-074: the activation's real owner, policy kernel, tools and native CLI. */
const plugin: Plugin = {
    id: "icm",
    async setup(ctx) {
        const activation = new Activation()
        let registration: { dispose(): Promise<void> } | undefined
        let cleaning: Promise<void> | undefined
        const cleanup = () =>
            (cleaning ??= (async () => {
                activation.close()
                try {
                    await registration?.dispose()
                } finally {
                    await activation.dispose()
                }
            })())
        const transientToast = async (body: ToastMessage): Promise<void> => {
            try {
                const output = await createOperatorOutput(ctx)
                try {
                    await output.notices.toast(null, body)
                } finally {
                    await output.dispose()
                }
            } catch (error) {
                // Operator delivery cannot turn an inactive host or deferred warning
                // into setup failure or an unhandled rejection (M1a audit F1).
                console.error("[ICM] operator output unavailable", error)
            }
        }
        const warning = createActivationWarning(activation, transientToast, (error) =>
            console.error("[ICM] operator warning failed", error),
        )
        try {
            const config = getConfig({
                directory: ctx.location.directory,
                // Config warnings use the same operator-only carrier, never session.prompt.
                client: {
                    notifications: {
                        toast: (_id: string | null, body: ToastMessage) => warning(body),
                    },
                },
                defer: activation.defer,
                readHostPermissions: false,
            })
            if (!config.enabled) return cleanup
            const logger = new Logger(config.debug, config.snapshots, false)
            registration = await activateIcmV2Services(ctx, {
                activation,
                config,
                logger,
                toast: transientToast,
                // scripts/v2/build.ts ships a flat server/CLI with adjacent bin/.
                cli: fileURLToPath(new URL("./cli.js", import.meta.url)),
                shim: fileURLToPath(new URL("./bin/", import.meta.url)),
                reportInactive: async (message) => {
                    logger.warn(message)
                    console.warn(message)
                    // Reporting alone needs the RPC carrier. Dispose it immediately: a
                    // rejected activation retains no registration, hooks, tools or IPC.
                    await transientToast({ title: "ICM inactive", message, variant: "warning" })
                },
            })
            return cleanup
        } catch (error) {
            await cleanup()
            throw error
        }
    },
}
export default plugin
