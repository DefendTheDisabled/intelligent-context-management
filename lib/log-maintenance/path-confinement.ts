import { lstat, mkdir, realpath } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"

function isErrnoCode(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === code
    )
}

/** A path as the confinement checks compare it: resolved, no trailing separator, case-folded on Windows. */
export function comparable(path: string): string {
    const normalized = resolve(path).replace(/[\\/]+$/, "")
    return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

export function assertSafePathSegment(value: string, label: string): void {
    if (
        value.length === 0 ||
        value === "." ||
        value === ".." ||
        value.includes("/") ||
        value.includes("\\") ||
        value.includes("\0")
    ) {
        throw new Error(`Refusing path-unsafe ${label}: ${JSON.stringify(value)}`)
    }
}

export function assertLexicallyInside(root: string, target: string): void {
    const canonicalRoot = resolve(root)
    const canonicalTarget = resolve(target)
    const inside = relative(canonicalRoot, canonicalTarget)
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
        throw new Error(`Refusing path outside the ICM log root: ${canonicalTarget}`)
    }
}

/**
 * Refuse links/reparse components on an existing path under the C-22 root.
 * This is an accident/concurrency boundary, not a claim against a same-user
 * adversary racing the final syscall (§5.3.4).
 */
export async function assertExistingPathConfined(root: string, target: string): Promise<void> {
    const canonicalRoot = await realpath(root)
    assertLexicallyInside(canonicalRoot, target)
    const pathRelative = relative(canonicalRoot, resolve(target))
    const components = pathRelative.split(/[\\/]+/).filter(Boolean)
    let current = canonicalRoot

    for (const component of components) {
        current = join(current, component)
        const stats = await lstat(current)
        if (stats.isSymbolicLink()) {
            throw new Error(`Refusing linked ICM maintenance path: ${current}`)
        }
        const resolved = await realpath(current)
        if (comparable(resolved) !== comparable(current)) {
            throw new Error(
                `Refusing reparse-point ICM maintenance path: expected ${current}; resolved ${resolved}`,
            )
        }
    }
}

/** Create one directory beneath a verified parent, then verify the result. */
export async function createConfinedDirectory(
    root: string,
    parent: string,
    name: string,
    recursive = false,
): Promise<string> {
    assertSafePathSegment(name, "directory name")
    await assertExistingPathConfined(root, parent)
    const target = join(parent, name)
    assertLexicallyInside(root, target)
    await mkdir(target, { recursive })
    await assertExistingPathConfined(root, target)
    return target
}

/** Ensure a fixed child directory exists without traversing a pre-existing link. */
export async function ensureConfinedChildDirectory(
    root: string,
    parent: string,
    name: string,
): Promise<string> {
    assertSafePathSegment(name, "directory name")
    await assertExistingPathConfined(root, parent)
    const target = join(parent, name)
    assertLexicallyInside(root, target)
    try {
        await assertExistingPathConfined(root, target)
    } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error
        await mkdir(target)
        await assertExistingPathConfined(root, target)
    }
    return target
}

export function isErrno(error: unknown, code: string): boolean {
    return isErrnoCode(error, code)
}

/** Native I/O errno, including the archive decoder's single error wrapper. */
export function isIoFailure(error: unknown): boolean {
    return [error, error instanceof Error ? error.cause : undefined].some(
        (value) =>
            typeof value === "object" &&
            value !== null &&
            "code" in value &&
            typeof value.code === "string" &&
            /^E[A-Z]+$/.test(value.code),
    )
}

/**
 * The one allowlist entry that is a replacement rather than a removal: the two
 * durable maintenance files, at their exact fixed paths, at the resolved root
 * (§5.3 step 5). Anything else is refused before a temp is even written.
 */
export function assertFixedStateFilePath(root: string, target: string): void {
    const canonicalRoot = resolve(root)
    const permitted = [".sweep-state.json", ".quarantine.json"].map((name) =>
        comparable(join(canonicalRoot, name)),
    )
    if (!permitted.includes(comparable(target))) {
        throw new Error(`Refusing atomic replacement outside the fixed state paths: ${target}`)
    }
}
