// Author: Associate-Opus (ses_e06e963ecffe95injinxJX8EAL) 2026-11-20T07:25-06:00
// CP-ctx-088 native gates: an accidental-egress guard preloaded into every Bun process of a run (Core, the ICM CLI it spawns,
// the driver). fetch and WebSocket may reach only 127.0.0.1; anything else throws FX_ORIGIN_BLOCKED and is logged. Simplified
// from testing/icm3-a6final/fixture/network-guard.ts. NOT an OS sandbox (node:http and raw sockets are not covered); the run's
// environment also carries a black-hole proxy and no credentials, and every configured provider points at the loopback fake.
import { appendFileSync } from "node:fs"
const logFile = process.env.FX_GUARD_LOG
const log = (value: Record<string, unknown>) => { if (logFile) try { appendFileSync(logFile, JSON.stringify({ at: Date.now(), pid: process.pid, ...value }) + "\n") } catch {} }
const loopback = (raw: string, protocols: string[]) => {
    try { const u = new URL(raw); return protocols.includes(u.protocol) && u.hostname === "127.0.0.1" && !u.username && !u.password } catch { return false }
}
const original = globalThis.fetch
const guarded = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const href = input instanceof Request ? input.url : String(input)
    if (!loopback(href, ["http:"])) { log({ event: "blocked-fetch", url: href.replace(/\?.*$/, "") }); throw new Error("FX_ORIGIN_BLOCKED") }
    return original(input, { ...init, redirect: "error" })
}, original)
guarded.preconnect = ((url: string | URL) => { if (!loopback(String(url), ["http:"])) { log({ event: "blocked-preconnect", url: String(url) }); throw new Error("FX_ORIGIN_BLOCKED") } }) as typeof fetch.preconnect
globalThis.fetch = guarded
const OriginalWebSocket = globalThis.WebSocket
if (OriginalWebSocket) {
    globalThis.WebSocket = new Proxy(OriginalWebSocket, {
        construct(target, args) {
            const href = String(args[0])
            if (!loopback(href, ["ws:"])) { log({ event: "blocked-websocket", url: href.replace(/\?.*$/, "") }); throw new Error("FX_ORIGIN_BLOCKED") }
            log({ event: "websocket", url: href })
            return Reflect.construct(target, args)
        },
    }) as typeof WebSocket
}
// Calibration: an external origin is refused, a loopback one passes the selector (not fetched here).
await guarded("https://fx-negative.invalid/").then(() => { throw new Error("guard calibration failed") }, (e) => { if (e.message !== "FX_ORIGIN_BLOCKED") throw e })
if (!loopback("http://127.0.0.1:1/x", ["http:"]) || loopback("http://127.0.0.2:1/x", ["http:"]) || loopback("http://localhost:1/x", ["http:"])) throw new Error("guard selector calibration failed")
