// Test-only runtime counterpart to the local type mapping; never bundled in ICM.
let useC0 = true
let packetHost
let runtimeModule
export function initialize(data) {
    useC0 = data.useC0
    packetHost = data.packetHost
    runtimeModule = data.runtimeModule
}
export function resolve(specifier, context, nextResolve) {
    if (useC0 && specifier === "@opencode/plugin/promise/acf-context")
        return nextResolve(
            runtimeModule ??
                new URL("../.c0/packages/plugin/src/promise/acf-context.ts", import.meta.url).href,
            context,
        )
    // Packet children use the installed stock SDK and dependencies, never C0 or
    // tsx's type-only paths. Relative imports retain their actual module parent.
    if (packetHost && !specifier.startsWith(".") && !/^[a-z][a-z0-9+.-]*:/i.test(specifier))
        return nextResolve(specifier, { ...context, parentURL: packetHost })
    return nextResolve(specifier, context)
}
