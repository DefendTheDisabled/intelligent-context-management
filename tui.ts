import { ICM_RPC } from "./rpc"
import type { Definition as NativeTuiPlugin } from "@opencode/plugin/tui/plugin"
import type { ToastMessage } from "./lib/host/notifications"

type Scope = { directory: string; workspaceID?: string }
export interface IcmTuiContext {
    location: Scope | undefined
    client: {
        rpc(definition: typeof ICM_RPC): {
            events: {
                on(
                    name: "toast" | "report",
                    handler: (event: { data: Readonly<Record<string, unknown>> }) => void,
                ): () => void
            }
        }
    }
    ui: {
        toast: { show(input: ToastMessage & { sessionID?: string }): void }
        dialog: { alert(input: { title: string; message: string }): Promise<void> }
    }
}

export default {
    id: "icm",
    // Subscriptions only: never await an RPC or dialog during first paint.
    setup(context: IcmTuiContext) {
        const rpc = context.client.rpc(ICM_RPC)
        const belongs = (data: Readonly<Record<string, unknown>>) =>
            context.location !== undefined &&
            data.directory === context.location.directory &&
            data.workspaceID === context.location.workspaceID
        const unsubscribe = [
            rpc.events.on("toast", ({ data }) => {
                if (!belongs(data) || typeof data.message !== "string") return
                const variant =
                    data.variant === "info" ||
                    data.variant === "success" ||
                    data.variant === "warning" ||
                    data.variant === "error"
                        ? data.variant
                        : undefined
                context.ui.toast.show({
                    message: data.message,
                    variant,
                    title: typeof data.title === "string" ? data.title : undefined,
                    duration: typeof data.duration === "number" ? data.duration : undefined,
                    sessionID: typeof data.sessionID === "string" ? data.sessionID : undefined,
                })
            }),
            rpc.events.on("report", ({ data }) => {
                if (!belongs(data) || typeof data.text !== "string") return
                if (data.kind === "notice") {
                    context.ui.toast.show({
                        title: "ICM",
                        message: data.text,
                        sessionID: typeof data.sessionID === "string" ? data.sessionID : undefined,
                    })
                    return
                }
                if (data.kind !== "command") return
                void context.ui.dialog.alert({ title: "ICM", message: data.text }).catch(() => {})
            }),
        ]
        return () => {
            for (const off of unsubscribe) off()
        }
    },
} satisfies NativeTuiPlugin
