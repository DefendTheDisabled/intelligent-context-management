import { createHash } from "node:crypto"
import type { StoredRow } from "./evidence"

export interface ShellResultSpan {
    readonly callID: string
    readonly command: string
    readonly bodyStart: number
    readonly bodyEnd: number
    readonly head: string
    readonly tail: string
}
export const shellCallID = (shellID: string): string =>
    `sh${createHash("sha256").update(shellID).digest("hex").slice(0, 22)}`
export const USER_SHELL_PREFIX = "The following shell command was executed by the user:\n"

/** Also used by the compiler and counted-form adapter; never searches inside a body. */
export const spliceShellBody = (text: string, start: number, end: number, body: string): string =>
    text.slice(0, start) + body + text.slice(end)

/**
 * The two wrappers OpenCode has written around a `!` result, newest first (CP-ctx-101 C9). Since
 * the v2.4.3 merge (b418ce8acc) Core writes `<background-result kind="shell" …>`
 * (`shell/result.ts::notification`, `session/background-result.ts::render`); rows stored by
 * earlier Core keep `<shell …>`. Both put `id="${jobID ?? shellID}"` first.
 */
const SHELL_WRAPPERS = [
    { open: `<background-result kind="shell" `, close: "\n</background-result>" },
    { open: "<shell ", close: "\n</shell>" },
] as const

export function shellResultSpan(
    row: StoredRow,
    rows: readonly StoredRow[],
): ShellResultSpan | undefined {
    const meta = row.metadata
    if (
        row.type !== "synthetic" ||
        meta?.source !== "shell" ||
        typeof meta.shellID !== "string" ||
        typeof meta.state !== "string" ||
        (meta.jobID !== undefined && typeof meta.jobID !== "string") ||
        typeof row.text !== "string"
    )
        return
    const id = typeof meta.jobID === "string" ? meta.jobID : meta.shellID
    for (const wrapper of SHELL_WRAPPERS) {
        const prefix = `${USER_SHELL_PREFIX}${wrapper.open}id="${id}" state="${meta.state}" command="`
        const span = wrappedSpan(row.text, prefix, wrapper.close, meta.shellID, rows)
        if (span) return span
    }
}

/** One wrapper's span; the command comes from the shell row when present, else from unambiguous text. */
function wrappedSpan(
    text: string,
    prefix: string,
    tail: string,
    shellID: string,
    rows: readonly StoredRow[],
): ShellResultSpan | undefined {
    if (!text.startsWith(prefix) || !text.endsWith(tail)) return
    const shell = rows.find((item) => item.type === "shell" && item.shellID === shellID)
    let head: string
    let command: string
    if (shell && typeof shell.command === "string") {
        command = shell.command
        head = `${prefix}${command}">\n`
        if (!text.startsWith(head)) return
    } else {
        const first = text.indexOf(`">\n`, prefix.length)
        if (first < 0 || text.indexOf(`">\n`, first + 1) >= 0) return
        command = text.slice(prefix.length, first)
        head = text.slice(0, first + 3)
    }
    if (head.length > text.length - tail.length) return
    return {
        callID: shellCallID(shellID),
        command,
        bodyStart: head.length,
        bodyEnd: text.length - tail.length,
        head,
        tail,
    }
}
