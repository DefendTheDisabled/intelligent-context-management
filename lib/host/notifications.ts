export interface ToastMessage {
    title?: string
    message: string
    variant?: "info" | "success" | "warning" | "error"
    duration?: number
}

/** Injected per activation. Events are not durable report storage (D1 remains open). */
export interface NotificationSink {
    toast(sessionID: string | null, body: ToastMessage): Promise<void>
    report(sessionID: string, text: string): Promise<void>
}

export async function sendToast(
    client: any,
    sessionID: string | null,
    input: { body: ToastMessage },
): Promise<void> {
    if (client.notifications) {
        await (client.notifications as NotificationSink).toast(sessionID, input.body)
        return
    }
    await client.tui.showToast(input)
}
