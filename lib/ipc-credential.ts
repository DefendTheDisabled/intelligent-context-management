import { createHmac, randomBytes, timingSafeEqual } from "crypto"

/**
 * CP-ctx-086 §2.1 — per-shell `icm-cmd` credentials.
 *
 * Core hands ICM's shell hook the true source of every shell it creates (an agent's native shell
 * tool call, or the user's `!` shell). ICM puts a credential naming that source in the shell's
 * `ICM_IPC_TOKEN`; the IPC listener that minted it later reads the caller's identity from the
 * credential alone. The key lives only in this closure: never in an environment, a log, a payload
 * or a reply, and each listener makes its own, so another listener's credentials fail.
 */
export type ShellSource =
    | { readonly type: "tool"; readonly sessionID: string; readonly messageID: string; readonly callID: string }
    | { readonly type: "session"; readonly sessionID: string; readonly messageID: string }

export interface ShellCredentials {
    /** The credential for one Core shell source, or `undefined` when it would exceed the size bound. */
    mint(source: ShellSource): string | undefined
    /** The source a credential names, or `undefined` for anything malformed, oversized or unsigned. */
    verify(token: string | null | undefined): ShellSource | undefined
}

const VERSION = "icm1"
/** Generous for Core's IDs, well below the header and environment ceilings. */
export const MAX_CREDENTIAL_LENGTH = 4096
const TAG_BYTES = 32
const SEGMENT = /^[A-Za-z0-9_-]+$/
const UTF8 = new TextDecoder("utf-8", { fatal: true })

const encode = (bytes: Buffer) => bytes.toString("base64url")

function tuple(source: ShellSource): string[] {
    return source.type === "tool"
        ? ["tool", source.sessionID, source.messageID, source.callID]
        : ["session", source.sessionID, source.messageID]
}

function parseSource(value: unknown): ShellSource | undefined {
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.length > 0)) return undefined
    if (value[0] === "tool" && value.length === 4)
        return { type: "tool", sessionID: value[1], messageID: value[2], callID: value[3] }
    if (value[0] === "session" && value.length === 3)
        return { type: "session", sessionID: value[1], messageID: value[2] }
    return undefined
}

export function createShellCredentials(key: Uint8Array = randomBytes(32)): ShellCredentials {
    const secret = Buffer.from(key)
    const sign = (body: string) => createHmac("sha256", secret).update(`${VERSION}.${body}`).digest()
    return {
        mint(source) {
            const fields = tuple(source)
            if (!parseSource(fields)) return undefined
            const body = encode(Buffer.from(JSON.stringify(fields), "utf8"))
            const token = `${VERSION}.${body}.${encode(sign(body))}`
            return token.length <= MAX_CREDENTIAL_LENGTH ? token : undefined
        },
        verify(token) {
            if (typeof token !== "string" || token.length > MAX_CREDENTIAL_LENGTH) return undefined
            const parts = token.split(".")
            if (parts.length !== 3 || parts[0] !== VERSION) return undefined
            const [, body, tag] = parts
            if (!SEGMENT.test(body) || !SEGMENT.test(tag)) return undefined
            const presented = Buffer.from(tag, "base64url")
            // Unpadded base64url only: a re-encoding that differs is not this credential.
            if (presented.length !== TAG_BYTES || encode(presented) !== tag) return undefined
            if (!timingSafeEqual(presented, sign(body))) return undefined
            const raw = Buffer.from(body, "base64url")
            if (encode(raw) !== body) return undefined
            try {
                // Strict UTF-8: a signed body whose bytes are not UTF-8 is malformed, not repaired.
                return parseSource(JSON.parse(UTF8.decode(raw)))
            } catch {
                return undefined
            }
        },
    }
}
