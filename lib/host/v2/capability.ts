/** CP-ctx-074 C-4; the built-in API pin is checked by Core's register handshake.
 * ContextDomain deliberately has no version property; incompatible register rejects
 * before installing an owner (C0's ContextApiIncompatible contract). */
export const ICM_CONTEXT_API_VERSION = 1

export const FOUNDATION_OWNER = {
    owner: "icm",
    api: ICM_CONTEXT_API_VERSION,
    owns: async () => false,
    labels: null,
    hooks: {
        preRender: async () => {},
        project: async () => ({ figure: 0, overTrigger: false }),
        floor: async () => ({}),
        prepared: async () => {},
        lifecycle: async () => {},
    },
}

export interface ContextCapability {
    register(input: typeof FOUNDATION_OWNER): Promise<{ dispose(): Promise<void> }>
}

export const INACTIVE_REPORT =
    `ICM 3.x needs OpenCode built from acf-main-v2 with the context subsystem (context API ${ICM_CONTEXT_API_VERSION}). ` +
    "ICM is inactive in this OpenCode."

/** One call per Location activation, before any policy registrations or IPC. */
export async function activateFoundation(
    context: ContextCapability | undefined,
    report: (message: string) => Promise<void>,
): Promise<{ dispose(): Promise<void> } | undefined> {
    if (typeof context?.register !== "function") {
        await report(INACTIVE_REPORT)
        return undefined
    }
    try {
        // TODO(C-5): replace this non-enrolling stub with the configured owner.
        return await context.register(FOUNDATION_OWNER)
    } catch (error) {
        if (
            error &&
            typeof error === "object" &&
            "_tag" in error &&
            error._tag === "ContextApiIncompatible"
        ) {
            await report(INACTIVE_REPORT)
            return undefined
        }
        throw error
    }
}
