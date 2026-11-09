import type { Context } from "@opencode-v2/plugin"
import { ICM_RPC } from "../../../rpc"
import type { NotificationSink } from "../notifications"
import { ICM_CLI_COMMANDS, cliOnlyCommandMessage } from "../../commands/types"
import type { Activation } from "./activation"
import type { ToastMessage } from "../notifications"

/** Admission is immediate; the activation owns delivery and drains it on disposal.
 * Use this at budgeted hooks, never await operator RPC inside their budget. */
export function createActivationWarning(
    activation: Pick<Activation, "closed" | "track">,
    send: (body: ToastMessage) => Promise<void>,
    failed: (error: unknown) => void,
): (body: ToastMessage) => Promise<void> {
    return (body) => {
        if (activation.closed) return Promise.resolve()
        const delivery = (async () => {
            try { await send(body) }
            catch (error) { try { failed(error) } catch {} }
        })()
        activation.track(delivery)
        return Promise.resolve()
    }
}

/** Q-AT (CP-ocp-097 v0.73 §17.32): Core's durable user-only note, Promise form. Core marks it;
 * it is never model input, an ordinal, a target, an anchor or an author. */
export type SessionNoteWriter = (input: { sessionID: string; title: string; body: string }) => Promise<unknown>

/** Core's note writer, or undefined on an older Core, where ICM keeps its operator reports. */
export function sessionNoteWriter(session: unknown): SessionNoteWriter | undefined {
    const note = (session as { note?: unknown } | null | undefined)?.note
    return typeof note === "function" ? (note as SessionNoteWriter).bind(session) : undefined
}

/** ICM's chat receipt (SAMS context-management:2718): one titled note per report. Core refuses a
 * blank title, so none is sent. A failed write is reported to `failed` and never fails the
 * management action or command that produced it. */
export function createReceiptNote(note: SessionNoteWriter, failed: (sessionID: string, error: unknown) => void) {
    return async (input: { sessionID: string; title: string; body: string }): Promise<void> => {
        try {
            await note({ ...input, title: input.title.trim() || "ICM receipt" })
        } catch (error) {
            try { failed(input.sessionID, error) } catch {}
        }
    }
}

export async function createOperatorOutput(
    ctx: Context,
    warn: (error: unknown) => void = (error) =>
        console.error("[ICM] operator output unavailable", error),
) {
    const rpc = await ctx.rpc.register(ICM_RPC, {})
    const scope = {
        directory: ctx.location.directory,
        ...(ctx.location.workspaceID !== undefined
            ? { workspaceID: ctx.location.workspaceID }
            : {}),
    }
    const defined = <T extends object>(value: T): T =>
        Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T
    // Operator transport cannot turn an already-applied management plan into an
    // apparent failure. Native RPC is ephemeral and may already be disposed.
    const emit = async (kind: "toast" | "report", data: Record<string, unknown>) => {
        try {
            if (kind === "toast") await rpc.events.emit("toast", defined(data))
            else await rpc.events.emit("report", defined(data))
        } catch (error) {
            try {
                warn(error)
            } catch {}
        }
    }
    const sink = (kind: "command" | "notice"): NotificationSink => ({
        toast: (sessionID, body) => emit("toast", { ...scope, sessionID, ...body }),
        report: (sessionID, text) => emit("report", { ...scope, sessionID, text, kind }),
    })
    return { notices: sink("notice"), commands: sink("command"), dispose: rpc.dispose }
}

const handled = new Set(
    ["context", "stats", "sweep", "help", "import", ...ICM_CLI_COMMANDS].map(
        (name) => `__ICM_${name.toUpperCase().replace(/-/g, "_")}_HANDLED__`,
    ),
)

export async function runNativeCommand(
    handler: (
        input: { command: string; sessionID: string; arguments: string },
        output: { parts: any[] },
    ) => Promise<void>,
    sessionID: string,
    args: string,
    report?: (sessionID: string, text: string) => Promise<void>,
): Promise<void> {
    const command = (args.trim().split(/\s+/)[0] ?? "").toLowerCase()
    if (report && (ICM_CLI_COMMANDS as readonly string[]).includes(command)) {
        await report(sessionID, cliOnlyCommandMessage(command))
        return
    }
    try {
        await handler({ command: "icm", sessionID, arguments: args }, { parts: [] })
    } catch (error) {
        if (!(error instanceof Error) || !handled.has(error.message)) throw error
    }
}
