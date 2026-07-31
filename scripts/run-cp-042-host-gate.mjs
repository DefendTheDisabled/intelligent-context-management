import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const hostRootInput = process.env.OPENCODE_PACKAGE_ROOT
if (!hostRootInput) {
    console.error("OPENCODE_PACKAGE_ROOT is required (OpenCode packages/opencode directory).")
    process.exit(2)
}

const hostRoot = path.resolve(hostRootInput)
const icmRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
const harness = path.join(
    icmRoot,
    "testing",
    "host-integration",
    "cp-042-opencode-boundaries.test.ts",
)

if (!existsSync(path.join(hostRoot, "package.json"))) {
    console.error(`OPENCODE_PACKAGE_ROOT does not contain package.json: ${hostRoot}`)
    process.exit(2)
}
if (!existsSync(harness)) {
    console.error(`CP-042 host harness not found: ${harness}`)
    process.exit(2)
}

const result = spawnSync("bun", ["test", "--timeout", "30000", harness], {
    cwd: hostRoot,
    env: {
        ...process.env,
        OPENCODE_PACKAGE_ROOT: hostRoot,
        ICM_WORKTREE_ROOT: icmRoot,
    },
    stdio: "inherit",
})

if (result.error) {
    console.error(`Unable to run Bun host gate: ${result.error.message}`)
    process.exit(2)
}
process.exit(result.status ?? 1)
