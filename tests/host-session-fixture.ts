import { createOpencodeClient } from "@opencode-ai/sdk"
import type { WithParts } from "../lib/state/types.js"

/** Real SDK response plumbing with a closed, network-free host transcript. Callers must
 * supply their actual raw fixture; only genuinely empty sessions should pass an empty array. */
export function hostSessionClient(
    raw: readonly WithParts[],
    parentFor: (sessionId: string) => string | undefined = () => undefined,
) {
    return createOpencodeClient({
        baseUrl: "http://fixture.invalid",
        fetch: async (request) => {
            const url = new URL(request instanceof Request ? request.url : String(request))
            const match = /^\/session\/([^/]+)(\/message)?$/.exec(url.pathname)
            if (!match) throw new Error(`Unexpected fixture host request: ${url.pathname}`)
            const id = decodeURIComponent(match[1])
            return new Response(JSON.stringify(match[2] ? raw : {
                id, parentID: parentFor(id), projectID: "fixture", directory: "fixture",
                title: "fixture", version: "1", time: { created: 1, updated: 1 },
            }), { headers: { "Content-Type": "application/json" } })
        },
    })
}
