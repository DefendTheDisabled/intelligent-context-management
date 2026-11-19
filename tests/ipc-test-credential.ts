/**
 * CP-ctx-086 — IPC test requests come from a named shell. The credential is minted by the listener
 * under test for that intended shell's Core source, never derived from a request body, so a test
 * that varies the body still exercises the listener's own identity check.
 */
import type { IcmIpcServer } from "../lib/ipc-server"
import type { ShellSource } from "../lib/ipc-credential"

export function shellCredential(server: Pick<IcmIpcServer, "mint">, source: ShellSource): string {
    const token = server.mint(source)
    if (!token) throw new Error("FIXTURE: this shell source cannot be credentialed")
    return token
}

/** A tool shell in `sessionID` running a read or maintenance command (no raw invoker needed). */
export const readerShell = (sessionID: string): ShellSource => ({
    type: "tool",
    sessionID,
    messageID: "msg_test_reader_shell",
    callID: "call_test_reader_shell",
})
