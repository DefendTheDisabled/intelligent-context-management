/**
 * `icm-cmd version`: which ICM this is. The CLI answers it itself, with no session or IPC call.
 *
 * A built packet reads its own `MANIFEST.json`, written by `scripts/v2/build.ts`: the package
 * version, the commit it was built from (`sourceCommit`, and `sourceDirty` when the checkout had
 * uncommitted changes) and the host pin (`hostPin`, the acf-opencode commit whose context API the
 * build was made against, from `c0-pin.json`). The host pin records the build; it is not a reading
 * of the OpenCode that is running.
 * Run from a source checkout, it reads `package.json` and `c0-pin.json` and asks Git for HEAD.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"

export const ICM_PACKAGE_NAME = "@defendthedisabled/intelligent-context-management"
const PACKET_SCHEMA = "icm-v2-packet-v2"

export interface IcmVersionInfo {
    origin: "packet" | "source"
    version: string | undefined
    sourceCommit: string | undefined
    /** A packet built from a checkout with uncommitted changes. Source checkouts do not report it. */
    sourceDirty?: boolean
    hostPin: string | undefined
}

const readJson = (path: string): any => {
    try {
        return JSON.parse(readFileSync(path, "utf8"))
    } catch {
        return undefined
    }
}
const text = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() !== "" ? value.trim() : undefined

/** Git's HEAD for a source checkout, or undefined when Git or the repository is unavailable. */
export function gitHead(cwd: string): string | undefined {
    try {
        return text(
            execFileSync("git", ["rev-parse", "HEAD"], {
                cwd,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
                timeout: 5_000,
                windowsHide: true,
            }),
        )
    } catch {
        return undefined
    }
}

/**
 * Version facts for the CLI at `cliPath`: the packet manifest beside it, else the nearest ICM
 * `package.json` above it. Undefined when neither is found.
 */
export function readVersionInfo(
    cliPath: string,
    head: (cwd: string) => string | undefined = gitHead,
): IcmVersionInfo | undefined {
    const directory = dirname(cliPath)
    const manifest = readJson(join(directory, "MANIFEST.json"))
    if (manifest?.schema === PACKET_SCHEMA)
        return {
            origin: "packet",
            version: text(manifest.version),
            sourceCommit: text(manifest.sourceCommit),
            ...(manifest.sourceDirty === true ? { sourceDirty: true } : {}),
            hostPin: text(manifest.hostPin),
        }
    for (let at = directory; ; at = dirname(at)) {
        const pkg = readJson(join(at, "package.json"))
        if (pkg?.name === ICM_PACKAGE_NAME)
            return {
                origin: "source",
                version: text(pkg.version),
                sourceCommit: head(at),
                hostPin: text(readJson(join(at, "c0-pin.json"))?.commit),
            }
        if (dirname(at) === at) return undefined
    }
}

export function formatVersion(info: IcmVersionInfo | undefined): string {
    if (!info)
        return "Intelligent Context Management: version unknown (no packet MANIFEST.json or ICM package.json found beside this CLI)"
    const commit =
        info.origin === "packet"
            ? `Packet built from commit ${info.sourceCommit ?? "(not recorded)"}${info.sourceDirty ? ", with uncommitted changes" : ""}`
            : info.sourceCommit
              ? `Source checkout at commit ${info.sourceCommit}`
              : "source (unknown commit)"
    return [
        `Intelligent Context Management ${info.version ?? "(version not recorded)"}`,
        commit,
        `Host pin ${info.hostPin ?? "(not recorded)"}: the acf-opencode commit whose context API this build was made against (a record of the build, not of the running OpenCode)`,
    ].join("\n")
}
