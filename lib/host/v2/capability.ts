/** Core exposes the major/features at ctx.context.api. Registration remains the
 * compatibility handshake and rejects before installing an incompatible owner. */
export const ICM_CONTEXT_API_VERSION = 1

/** The stock SDK lacks this module. Call only after Core's registration handshake. */
export async function loadContextRuntime() {
    const { lineage, applies, contains } = await import("@opencode/plugin/promise/acf-context")
    if ([lineage, applies, contains].some((value) => typeof value !== "function"))
        throw Object.assign(
            new Error("ICM Core runtime must export lineage, applies and contains functions"),
            {
                name: "IcmContextRuntimeUnavailable",
            },
        )
    return { lineage, applies, contains }
}

export const FOUNDATION_OWNER = {
    owner: "icm",
    api: ICM_CONTEXT_API_VERSION,
    owns: async () => false,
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
    `ICM 3.x needs OpenCode built from acf-main-v2 with the Part 2 context subsystem (context API major ${ICM_CONTEXT_API_VERSION}). ` +
    "ICM is inactive in this Location."

/** Conflict is an inactive activation, not a reason to replace the first owner.
 * Identity mismatches and ordinary setup errors remain defects and still throw. */
export function inactiveRegistrationReport(error: unknown): string | undefined {
    if (!error || typeof error !== "object" || !("_tag" in error)) return
    if (error._tag === "ContextApiIncompatible") return INACTIVE_REPORT
    if (error._tag === "ContextOwnerConflict")
        return "ICM is inactive in this Location: another context-management plugin is already registered as the owner."
}

/** One call per Location activation, before any policy registrations or IPC. */
export async function activateFoundation(
    context: ContextCapability | undefined,
    report: (message: string) => Promise<void>,
): Promise<{ dispose(): Promise<void> } | undefined> {
    if (typeof context?.register !== "function") {
        await report(INACTIVE_REPORT)
        return undefined
    }
    let registration: { dispose(): Promise<void> } | undefined
    try {
        // TODO(C-5): replace this non-enrolling stub with the configured owner.
        registration = await context.register(FOUNDATION_OWNER)
        await loadContextRuntime()
        return registration
    } catch (error) {
        try {
            await registration?.dispose()
        } catch {}
        const message = inactiveRegistrationReport(error)
        if (message !== undefined) {
            await report(message)
            return undefined
        }
        throw error
    }
}
