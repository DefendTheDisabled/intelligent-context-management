// Cross-platform `clean` for the build chain.
//
// This replaces `rm -rf dist`. npm runs scripts through `cmd.exe` on Windows, where `rm`
// does not exist — so the old script exited 1 BEFORE `tsc` ran, and `npm run build` could
// never emit. The failure was silent in the way that matters: `dist/` stayed on disk holding
// a previous build, and since ICM's package `main` is `./dist/server.js`, a deploy would ship
// that stale output. Project AGENTS.md's REBUILD REQUIRED step is exactly what that defeats.
// (The confusion is worth naming: `rm` IS available in PowerShell as an alias for
// Remove-Item, so the script looks fine when pasted into a shell by hand. npm does not use
// PowerShell.)
//
// The directory is resolved from THIS FILE's location, not from `process.cwd()`. `rm -rf dist`
// is cwd-relative and would delete whatever `dist` the caller happened to be standing in;
// anchoring to the script pins it to this package regardless of where npm is invoked from.
import { rmSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const target = join(packageRoot, "dist")

// `force` makes a missing directory a no-op, which is the first-build case and not an error.
rmSync(target, { recursive: true, force: true })
