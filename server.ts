import type { Plugin } from "@opencode-v2/plugin"
import { getConfig } from "./lib/config"
import { Activation } from "./lib/host/v2/activation"
import { createOperatorOutput, createActivationWarning } from "./lib/host/v2/operator"
import { activateFoundation, type ContextCapability } from "./lib/host/v2/capability"
import type { ToastMessage } from "./lib/host/notifications"

// Credential-free packet qualification, with no activation or session creation.
export { loadO200kBodyCounter } from "./lib/accounting/o200k-body-counter"
export { loadClaudeUtokV5OpusCounter } from "./lib/accounting/claude-utok-all-family"

/** CP-ctx-074 M1a: capability handshake and a non-enrolling registration stub only. */
const plugin: Plugin = {
    id: "icm",
    async setup(ctx) {
        const activation = new Activation()
        let registration: { dispose(): Promise<void> } | undefined
        const cleanup = async () => {
            activation.close()
            await registration?.dispose()
            await activation.dispose()
        }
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
            registration = await activateFoundation(
                (ctx as unknown as { context?: ContextCapability }).context,
                async (message) => {
                    console.warn(message)
                    // Reporting alone needs the RPC carrier. Dispose it immediately: a
                    // rejected activation retains no registration, hooks, tools or IPC.
                    await transientToast({ title: "ICM inactive", message, variant: "warning" })
                },
            )
            // TODO(C-5): real owns/labels/hooks and setHostToolBinding(V2_HOST_BINDING).
            // TODO(C-15): tools, commands, shell and IPC.
            // TODO(C-13): verify the notice/tail/refusal surfaces in the context callback.
            return cleanup
        } catch (error) {
            await cleanup()
            throw error
        }
    },
}
export default plugin
