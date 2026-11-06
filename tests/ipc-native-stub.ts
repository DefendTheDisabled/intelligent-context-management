/**
 * A `native` option for IPC-level tests: the server's own routing (auth, payload, which commands
 * reach authority/raw history, lane) through the real fetch handler. Proof of the invoking call
 * is command-services' job and is tested there (`host-v2-native-commands`, `host-v2-cli-lifetime`);
 * here `authorize` either admits (with the invoker the test names, as command-services would
 * return its proved boundary) or refuses as the test directs.
 */
import type { IcmIpcServerOptions } from "../lib/ipc-server"

export function ipcNativeStub(
    states: ReadonlyMap<string, any>,
    options: { messages?: any[]; refuse?: string; invoker?: import("../lib/state/types").ToolCallBoundary } = {},
) {
    const calls = { getState: 0, capture: [] as string[], readMessages: 0, authorize: [] as string[] }
    const native: IcmIpcServerOptions["native"] = {
        getState(id) {
            calls.getState += 1
            return states.get(id)
        },
        capture(id) {
            calls.capture.push(id)
            return {
                check() {},
                authorize: (payload) => native.authorize(payload),
            }
        },
        async readMessages() {
            calls.readMessages += 1
            return options.messages ?? []
        },
        async authorize(payload) {
            calls.authorize.push(payload.command)
            if (options.refuse) throw new Error(options.refuse)
            return {
                ...(options.invoker ? { invoker: options.invoker } : {}),
                check() {},
                beforeInstall() {},
                async persistCandidate() {
                    return true
                },
            }
        },
    }
    return { native, calls }
}
