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
        typeof row.text !== "string"
    )
        return
    const prefix = `${USER_SHELL_PREFIX}<shell id="${meta.shellID}" state="${meta.state}" command="`
    const tail = "\n</shell>"
    if (!row.text.startsWith(prefix) || !row.text.endsWith(tail)) return
    const shell = rows.find((item) => item.type === "shell" && item.shellID === meta.shellID)
    let head: string
    let command: string
    if (shell && typeof shell.command === "string") {
        command = shell.command
        head = `${prefix}${command}">\n`
        if (!row.text.startsWith(head)) return
    } else {
        const first = row.text.indexOf(`">\n`, prefix.length)
        if (first < 0 || row.text.indexOf(`">\n`, first + 1) >= 0) return
        command = row.text.slice(prefix.length, first)
        head = row.text.slice(0, first + 3)
    }
    if (head.length > row.text.length - tail.length) return
    return {
        callID: shellCallID(meta.shellID),
        command,
        bodyStart: head.length,
        bodyEnd: row.text.length - tail.length,
        head,
        tail,
    }
}
