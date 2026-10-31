// Build/test prerequisite only, never an ordinary-session check or automatic export.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

try {
    const pin = JSON.parse(readFileSync(new URL("../c0-pin.json", import.meta.url), "utf8"))
    const receipt = JSON.parse(readFileSync(new URL("../.c0/SHA256.json", import.meta.url), "utf8"))
    if (receipt.pin !== pin.commit) throw new Error("stale pin")
} catch {
    throw new Error(
        `Missing or stale C0 export in ${fileURLToPath(new URL("..", import.meta.url))}. ` +
            "Run `npm run c0:export` before the full tests or typecheck; a new pin requires `-- <commit> <host Git repository> <Core results.json>`.",
    )
}
