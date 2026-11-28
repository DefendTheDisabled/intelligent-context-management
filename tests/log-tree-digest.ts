import { createHash } from "node:crypto"
import { lstatSync, readdirSync, readFileSync } from "node:fs"
import { join, relative, sep } from "node:path"

/**
 * One entry of a folder tree, for "nothing under here changed" checks (CP-ctx-100 T-3, T-5).
 * A file carries its size, its bytes' SHA-256 and its modification time, so an untouched file
 * and one rewritten with the same bytes differ; a folder carries its modification time, which
 * moves when an entry is created, removed or renamed in it.
 */
export interface TreeEntry {
    /** Relative to the tree's root, with `/` separators. */
    path: string
    kind: "dir" | "file" | "link" | "other"
    size: number
    sha256: string
    mtimeMs: number
}

/**
 * Every entry under `root` (the root itself excluded), hidden files included, sorted by path.
 * Links are recorded as links and never followed.
 */
export function digestTree(root: string): TreeEntry[] {
    const entries: TreeEntry[] = []
    const walk = (directory: string): void => {
        for (const name of readdirSync(directory).sort()) {
            const path = join(directory, name)
            const stats = lstatSync(path)
            const entry: TreeEntry = {
                path: relative(root, path).split(sep).join("/"),
                kind: stats.isDirectory()
                    ? "dir"
                    : stats.isFile()
                      ? "file"
                      : stats.isSymbolicLink()
                        ? "link"
                        : "other",
                size: stats.isFile() ? stats.size : 0,
                sha256: stats.isFile()
                    ? createHash("sha256").update(readFileSync(path)).digest("hex")
                    : "",
                mtimeMs: stats.mtimeMs,
            }
            entries.push(entry)
            if (entry.kind === "dir") walk(path)
        }
    }
    walk(root)
    return entries
}
