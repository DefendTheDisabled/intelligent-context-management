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
            "Run `npm run c0:export` with ICM_HOST_REPO naming an acf-opencode clone (or `npm run c0:export -- <commit> <acf-opencode repository>`) before the full tests or typecheck; " +
            "a new pin also requires `<Core results.json>`. Without acf-opencode, `npm run test:public` runs the tests that need no export (tests/README.md).",
    )
}
