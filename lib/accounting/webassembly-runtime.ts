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
