/**
 * The CLI's one request carries a credential (the IPC bearer token) and session coordinates, so it
 * must reach ICM's own listener directly: the IPC server binds 127.0.0.1 on a random port
 * (lib/ipc-server.ts) and publishes `http://127.0.0.1:<port>`.
 *
 * Bun's `fetch` follows `HTTP_PROXY`/`http_proxy` from the environment, including a project's `.env`.
 * `proxy: false` is ignored by Bun before 1.4.4, and `NO_PROXY=127.0.0.0/8` is not matched before
 * it either, while a literal `NO_PROXY=127.0.0.1` set in this process is honoured from 1.3.14 on.
 * So the CLI does all three: it accepts only a plain loopback URL, sets the literal `NO_PROXY`, and
 * passes `proxy: false` with `redirect: "error"`.
 */

/** The command endpoint for an exact `http://127.0.0.1:<port>` IPC URL, or undefined for any other. */
export function loopbackCommandUrl(ipcUrl: string): string | undefined {
    let url: URL
    try {
        url = new URL(ipcUrl)
    } catch {
        return undefined
    }
    if (
        url.protocol !== "http:" ||
        url.hostname !== "127.0.0.1" ||
        !/^[1-9][0-9]*$/.test(url.port) ||
        url.username !== "" ||
        url.password !== "" ||
        url.pathname !== "/" ||
        url.search !== "" ||
        url.hash !== ""
    ) {
        return undefined
    }
    return `http://127.0.0.1:${url.port}/command`
}

/**
 * Exempt 127.0.0.1 from any environment proxy for this process. The CLI is a one-shot process whose
 * only request goes to 127.0.0.1, so the literal value replaces any other: it is the form measured
 * direct on every supported Bun, where a list or a CIDR form was not established.
 */
export function bypassProxiesForLoopback(env: NodeJS.ProcessEnv = process.env): void {
    env.NO_PROXY = "127.0.0.1"
    env.no_proxy = "127.0.0.1"
}

/** The transport options the CLI's request uses. `proxy` is Bun's; other runtimes ignore it. */
export const LOOPBACK_FETCH_OPTIONS = Object.freeze({ proxy: false, redirect: "error" }) as {
    readonly proxy: false
    readonly redirect: "error"
}
