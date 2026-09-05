import type { WithParts } from "../state/types"

/** Bounded, nonblank identity components; validation never normalizes or invents a value. */
export function isReadingIdentityString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0 && Buffer.byteLength(value) <= 512
}

/**
 * The last ACTUAL step-finish is the event, even when its ID is malformed. `null` means no
 * such event; `{ partId: null }` means an event without usable part identity. Neither caller
 * may skip that event and borrow an older ID. Keeping those cases distinct also prevents the
 * journal cutoff from using its no-step-finish fallback as a false older event identity.
 */
export function selectLastStepFinishIdentity(message: WithParts): { partId: string | null } | null {
    const parts = Array.isArray(message.parts) ? message.parts : []
    for (let i = parts.length - 1; i >= 0; i--) {
        const part = parts[i] as { type?: unknown; id?: unknown }
        if (part?.type === "step-finish") {
            return { partId: isReadingIdentityString(part.id) ? part.id : null }
        }
    }
    return null
}
