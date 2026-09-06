import {
    createOrdinaryBodyCounter,
    OrdinaryBodyCounterInitializationError,
    OrdinaryBodyCounterRuntimeError,
    type OrdinaryBodyCounter,
    type OrdinaryBodyCounterDescriptor,
} from "./ordinary-body-counter.js"
import { isWasmMemory, type WasmExports, type WasmMemory } from "./webassembly-runtime.js"

const MAX_WASM_U32 = 0xffff_ffff

type WasmAlloc = (length: number) => number
type WasmDealloc = (pointer: number, length: number) => void
type WasmCount = (pointer: number, length: number, family: number) => number

export interface WasmBodyCounterExports {
    readonly memory: WasmMemory
    readonly alloc: WasmAlloc
    readonly dealloc: WasmDealloc
    readonly count: WasmCount
}

function requireFunction<T extends (...args: number[]) => unknown>(
    exports: WasmExports,
    name: string,
    profileId: string,
): T {
    const value = exports[name]
    if (typeof value !== "function") {
        throw new OrdinaryBodyCounterInitializationError(
            "wasm-abi",
            profileId,
            `Selected ordinary body counter is missing WASM function export ${JSON.stringify(name)}`,
        )
    }
    return value as unknown as T
}

export function validateWasmBodyCounterExports(
    exports: WasmExports,
    profileId: string,
): WasmBodyCounterExports {
    const memory = exports.memory
    if (!isWasmMemory(memory)) {
        throw new OrdinaryBodyCounterInitializationError(
            "wasm-abi",
            profileId,
            'Selected ordinary body counter is missing WASM memory export "memory"',
        )
    }
    return Object.freeze({
        memory,
        alloc: requireFunction<WasmAlloc>(exports, "alloc", profileId),
        dealloc: requireFunction<WasmDealloc>(exports, "dealloc", profileId),
        count: requireFunction<WasmCount>(exports, "count", profileId),
    })
}

function runtimeError(
    code: ConstructorParameters<typeof OrdinaryBodyCounterRuntimeError>[0],
    descriptor: OrdinaryBodyCounterDescriptor,
    message: string,
    cause?: unknown,
): OrdinaryBodyCounterRuntimeError {
    return new OrdinaryBodyCounterRuntimeError(code, descriptor.profileId, message, cause)
}

/**
 * Build the synchronous product driver over an already-instantiated raw WASM ABI.
 * Allocation can grow linear memory, so the writable view is always constructed after `alloc`.
 */
export function createWasmBodyCounter(
    rawExports: WasmExports,
    descriptor: OrdinaryBodyCounterDescriptor,
    family: number,
): OrdinaryBodyCounter {
    const counterDescriptor = Object.freeze({
        profileId: descriptor.profileId,
        algorithmRevision: descriptor.algorithmRevision,
        assetId: descriptor.assetId,
    })
    if (!Number.isInteger(family) || family < 0 || family > MAX_WASM_U32) {
        throw new OrdinaryBodyCounterInitializationError(
            "wasm-abi",
            counterDescriptor.profileId,
            `Selected ordinary body counter has invalid WASM family id ${String(family)}`,
        )
    }
    const wasm = validateWasmBodyCounterExports(rawExports, counterDescriptor.profileId)
    const encoder = new TextEncoder()

    return createOrdinaryBodyCounter(counterDescriptor, (text) => {
        if (text.length === 0) return 0
        const bytes = encoder.encode(text)
        const length = bytes.byteLength
        if (length > MAX_WASM_U32) {
            throw runtimeError(
                "input-too-large",
                counterDescriptor,
                `Ordinary body input is ${length} UTF-8 bytes; the WASM ABI accepts at most ${MAX_WASM_U32}`,
            )
        }

        let pointer: number
        try {
            pointer = wasm.alloc(length)
        } catch (cause) {
            throw runtimeError(
                "wasm-allocation-trap",
                counterDescriptor,
                "Selected ordinary body counter trapped while allocating WASM input",
                cause,
            )
        }
        if (!Number.isSafeInteger(pointer) || pointer < 0 || pointer > MAX_WASM_U32) {
            throw runtimeError(
                "wasm-invalid-pointer",
                counterDescriptor,
                `Selected ordinary body counter returned invalid WASM pointer ${String(pointer)}`,
            )
        }

        let primaryError: unknown
        let result: number | undefined
        try {
            // `alloc` may have replaced `memory.buffer`; constructing this view earlier is unsound.
            const buffer = wasm.memory.buffer
            const end = pointer + length
            if (!Number.isSafeInteger(end) || end > buffer.byteLength) {
                throw runtimeError(
                    "wasm-memory-range",
                    counterDescriptor,
                    `Selected ordinary body counter allocated range ${pointer}..${end} outside ${buffer.byteLength}-byte WASM memory`,
                )
            }
            new Uint8Array(buffer, pointer, length).set(bytes)

            try {
                result = wasm.count(pointer, length, family)
            } catch (cause) {
                throw runtimeError(
                    "wasm-count-trap",
                    counterDescriptor,
                    "Selected ordinary body counter trapped while counting WASM input",
                    cause,
                )
            }
            if (!Number.isSafeInteger(result) || result < 0 || result > MAX_WASM_U32) {
                throw runtimeError(
                    "wasm-invalid-result",
                    counterDescriptor,
                    `Selected ordinary body counter returned invalid token count ${String(result)}`,
                )
            }
        } catch (error) {
            primaryError = error
        }
        try {
            wasm.dealloc(pointer, length)
        } catch (cause) {
            if (primaryError === undefined) {
                primaryError = runtimeError(
                    "wasm-deallocation-trap",
                    counterDescriptor,
                    "Selected ordinary body counter trapped while releasing WASM input",
                    cause,
                )
            }
        }
        if (primaryError !== undefined) throw primaryError
        return result as number
    })
}
