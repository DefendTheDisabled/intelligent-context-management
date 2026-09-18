export interface WasmMemory {
    readonly buffer: ArrayBufferLike
    grow(delta: number): number
}

export type WasmExports = Readonly<Record<string, unknown>>

export interface WasmModule {}

export interface WasmInstance {
    readonly exports: WasmExports
}

export interface WasmModuleImportDescriptor {
    readonly module: string
    readonly name: string
    readonly kind: string
}

export interface WasmModuleExportDescriptor {
    readonly name: string
    readonly kind: string
}

export interface WebAssemblyHost {
    readonly Memory: new (descriptor: {
        initial: number
        maximum?: number
        shared?: boolean
    }) => WasmMemory
    readonly Module: {
        new (bytes: Uint8Array): WasmModule
        imports(module: WasmModule): WasmModuleImportDescriptor[]
        exports(module: WasmModule): WasmModuleExportDescriptor[]
    }
    instantiate(
        module: WasmModule,
        imports: Readonly<Record<string, unknown>>,
    ): Promise<WasmInstance>
    /**
     * Synchronous instantiation, for CP EP-5's measured bounded fallback only.
     *
     * OPTIONAL on purpose. It is not part of `getWebAssemblyHost`'s required set, so a host that
     * lacks it still serves the ordinary async path exactly as before; requiring it here would let
     * a new capability regress the path that already works. The sync loader checks for it and
     * declines rather than assuming.
     */
    readonly Instance?: new (
        module: WasmModule,
        imports: Readonly<Record<string, unknown>>,
    ) => WasmInstance
}

/** The host narrowed to one that can actually construct synchronously. */
export type SynchronousWebAssemblyHost = WebAssemblyHost & {
    readonly Instance: new (
        module: WasmModule,
        imports: Readonly<Record<string, unknown>>,
    ) => WasmInstance
}

export function supportsSynchronousInstantiation(
    host: WebAssemblyHost,
): host is SynchronousWebAssemblyHost {
    return typeof host.Instance === "function"
}

export function getWebAssemblyHost(): WebAssemblyHost | null {
    const candidate = (globalThis as unknown as { WebAssembly?: unknown }).WebAssembly
    if (candidate === null || typeof candidate !== "object") return null
    const host = candidate as Partial<WebAssemblyHost>
    if (
        typeof host.Memory !== "function" ||
        typeof host.Module !== "function" ||
        typeof host.Module.imports !== "function" ||
        typeof host.Module.exports !== "function" ||
        typeof host.instantiate !== "function"
    ) {
        return null
    }
    return host as WebAssemblyHost
}

export function isWasmMemory(value: unknown): value is WasmMemory {
    if (value === null || typeof value !== "object") return false
    const candidate = value as Partial<WasmMemory>
    return (
        typeof candidate.grow === "function" &&
        candidate.buffer !== undefined &&
        typeof candidate.buffer.byteLength === "number"
    )
}
