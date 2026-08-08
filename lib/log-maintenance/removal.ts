import { lstat, readdir, rmdir, unlink } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { ARCHIVE_SUFFIX, RECOVERY_SUFFIX, parseArchiveName, parseSnapshotName } from "../log-paths"
import { CONTEXT_DIRNAME, STAGING_DIRNAME, SWEEP_LOCK_FILENAME } from "./constants"
import { assertExistingPathConfined, assertLexicallyInside, isErrno } from "./path-confinement"
import type { PromotionProvenance } from "./types"

/**
 * §5.3 step 5 — the class-directed destructive allowlist.
 *
 * Revisions 10–11 required every destructively-touched name to pass C-30's
 * snapshot filter, which rejects four legitimate ICM-owned classes and made
 * D-20's contract unsatisfiable. The gate is therefore per class: **every call
 * validates against its own class *and* the C-22 root**, and a name matching no
 * class is refused and reported rather than deleted.
 *
 * The three recovery-name classes all present the identical string
 * `<gen>.verified` inside `context/`, so the grammar alone cannot separate them
 * — a gate that validates only the name admits all three wherever it admits any.
 * What separates them is the **guard**, and each guard is evaluated here rather
 * than at the call site so the mechanical check is *"every recovery-name unlink
 * is one of three, at its own site."*
 *
 * A refusal is returned, never thrown: refusing one deletion must not abort a
 * sweep, and every refusal is reported.
 */

export type RemovalOutcome =
    | { status: "removed" }
    | { status: "absent" }
    | { status: "refused"; reason: string }

export interface ExpiryAuthorization {
    readonly kind: "expiry"
    readonly generation: string
    readonly activityAge: number
    readonly wallAge: number
    readonly retainDays: number
}

export type RemovalRequest =
    | {
          class: "detached-original"
          logRoot: string
          stagingDirectory: string
          name: string
      }
    | {
          class: "staging-temp"
          logRoot: string
          stagingDirectory: string
          name: string
      }
    | {
          /** EXPIRY only — the sole unlink of a published-generation recovery name. */
          class: "expiry-recovery-name"
          logRoot: string
          contextDirectory: string
          generation: string
          authorization: ExpiryAuthorization
      }
    | {
          /** Step 3f's quarantining branch only. */
          class: "attempt-owned-prepublication"
          logRoot: string
          contextDirectory: string
          generation: string
          provenance: PromotionProvenance
          detachedOriginalsSurvive: boolean
      }
    | {
          /** Postcondition 1's repair only. */
          class: "wrong-object-occupant"
          logRoot: string
          contextDirectory: string
          generation: string
          finalPath: string
      }
    | {
          class: "archive"
          logRoot: string
          contextDirectory: string
          generation: string
          authorization: ExpiryAuthorization
      }
    | {
          class: "staging-directory"
          logRoot: string
          stagingRoot: string
          name: string
      }
    | {
          class: "lock"
          logRoot: string
      }

function refuse(reason: string): RemovalOutcome {
    return { status: "refused", reason }
}

function comparable(path: string): string {
    const normalized = resolve(path)
    return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function isValidGeneration(generation: string): boolean {
    return parseArchiveName(`${generation}${ARCHIVE_SUFFIX}`) !== null
}

/** `<gen>.<pid>.<rand>.tmp`, parsed from the right. `<rand>` carries no dots. */
export function parseStagingTempName(name: string): string | null {
    if (!name.endsWith(".tmp")) return null
    const stem = name.slice(0, -".tmp".length)
    const randomIndex = stem.lastIndexOf(".")
    if (randomIndex <= 0) return null
    const pidIndex = stem.lastIndexOf(".", randomIndex - 1)
    if (pidIndex <= 0) return null
    const random = stem.slice(randomIndex + 1)
    const pid = stem.slice(pidIndex + 1, randomIndex)
    const generation = stem.slice(0, pidIndex)
    if (random.length === 0 || !/^\d+$/.test(pid) || !isValidGeneration(generation)) return null
    return generation
}

/** `<sessionId>.<uuid>`, the only staging child-directory form. */
export function parseStagingDirectoryName(name: string): { sessionId: string } | null {
    const separator = name.lastIndexOf(".")
    if (separator <= 0 || separator === name.length - 1) return null
    const sessionId = name.slice(0, separator)
    const uuid = name.slice(separator + 1)
    if (sessionId.includes("/") || sessionId.includes("\\")) return null
    if (!/^[0-9a-fA-F-]{8,}$/.test(uuid)) return null
    return { sessionId }
}

function assertStagingGenerationDirectory(logRoot: string, stagingDirectory: string): void {
    const expectedParent = comparable(join(logRoot, STAGING_DIRNAME))
    if (comparable(dirname(stagingDirectory)) !== expectedParent) {
        throw new Error(`Not a staging generation directory: ${stagingDirectory}`)
    }
    if (parseStagingDirectoryName(basename(stagingDirectory)) === null) {
        throw new Error(`Staging directory name does not parse: ${stagingDirectory}`)
    }
}

function assertContextDirectory(logRoot: string, contextDirectory: string): void {
    if (comparable(contextDirectory) !== comparable(join(logRoot, CONTEXT_DIRNAME))) {
        throw new Error(`Not the C-22 context directory: ${contextDirectory}`)
    }
}

interface Identity {
    dev: bigint
    ino: bigint
}

/**
 * Identity is read with `lstat(path, { bigint: true })` and compared as
 * **BigInts**. Node's default `bigint: false` returns Numbers, which are not an
 * exact carrier for 64-bit filesystem identities: on the target volume a live
 * inode measures `34621422138024444`, for which `Number.isSafeInteger()` is
 * `false`. A *false equality* there would silently retain a foreign generation's
 * bytes under this generation's recovery name — the exact hazard the rule exists
 * to close. A zero or unavailable identity fails closed.
 */
async function readIdentity(path: string): Promise<Identity | null> {
    try {
        const stats = await lstat(path, { bigint: true })
        if (stats.isSymbolicLink() || !stats.isFile()) return null
        if (stats.ino === 0n) return null
        return { dev: stats.dev, ino: stats.ino }
    } catch {
        return null
    }
}

export function sameObject(left: Identity | null, right: Identity | null): boolean {
    if (left === null || right === null) return false
    return left.dev === right.dev && left.ino === right.ino
}

function authorizationSatisfied(
    authorization: ExpiryAuthorization,
    generation: string,
): string | null {
    if (authorization.kind !== "expiry") return "authorization is not an expiry grant"
    if (authorization.generation !== generation) {
        return `authorization names generation ${authorization.generation}, not ${generation}`
    }
    if (!(authorization.activityAge >= authorization.retainDays)) {
        return `activity age ${authorization.activityAge} has not reached retainDays ${authorization.retainDays}`
    }
    if (!(authorization.wallAge >= authorization.retainDays)) {
        return `wall age ${authorization.wallAge} has not reached retainDays ${authorization.retainDays}`
    }
    return null
}

async function unlinkConfined(logRoot: string, path: string): Promise<RemovalOutcome> {
    try {
        // Re-validate the resolved path immediately at the destructive call
        // rather than once at classification (§5.3 step 5). This narrows a race
        // it cannot close; §5.3.4 states that bound rather than claiming more.
        await assertExistingPathConfined(logRoot, path)
        await unlink(path)
        return { status: "removed" }
    } catch (error) {
        if (isErrno(error, "ENOENT")) return { status: "absent" }
        return refuse(error instanceof Error ? error.message : String(error))
    }
}

export async function performGuardedRemoval(request: RemovalRequest): Promise<RemovalOutcome> {
    try {
        switch (request.class) {
            case "detached-original": {
                if (parseSnapshotName(request.name) === null) {
                    return refuse(`not C-30 snapshot grammar: ${request.name}`)
                }
                assertStagingGenerationDirectory(request.logRoot, request.stagingDirectory)
                const path = join(request.stagingDirectory, request.name)
                assertLexicallyInside(request.logRoot, path)
                return await unlinkConfined(request.logRoot, path)
            }

            case "staging-temp": {
                if (parseStagingTempName(request.name) === null) {
                    return refuse(`not <gen>.<pid>.<rand>.tmp grammar: ${request.name}`)
                }
                assertStagingGenerationDirectory(request.logRoot, request.stagingDirectory)
                const path = join(request.stagingDirectory, request.name)
                assertLexicallyInside(request.logRoot, path)
                return await unlinkConfined(request.logRoot, path)
            }

            case "expiry-recovery-name": {
                if (!isValidGeneration(request.generation)) {
                    return refuse(`generation does not parse: ${request.generation}`)
                }
                assertContextDirectory(request.logRoot, request.contextDirectory)
                const denial = authorizationSatisfied(request.authorization, request.generation)
                if (denial !== null) return refuse(`expiry not authorized — ${denial}`)
                const path = join(
                    request.contextDirectory,
                    `${request.generation}${RECOVERY_SUFFIX}`,
                )
                assertLexicallyInside(request.logRoot, path)
                return await unlinkConfined(request.logRoot, path)
            }

            case "attempt-owned-prepublication": {
                if (!isValidGeneration(request.generation)) {
                    return refuse(`generation does not parse: ${request.generation}`)
                }
                assertContextDirectory(request.logRoot, request.contextDirectory)
                // Provenance is established at step 3(e) and nowhere else. A
                // recovering sweep has none and cannot derive one, so this unlink
                // is simply not available to it — presence, name, mtime, age and
                // manifest similarity are all equally consistent with a peer
                // having published the same generation.
                if (request.provenance.kind !== "createdByThisAttempt") {
                    return refuse(
                        `recovery name is not attempt-owned (${request.provenance.kind}) — leave in place and report`,
                    )
                }
                // Removing it must discard reproducible work, never the last
                // representation.
                if (!request.detachedOriginalsSurvive) {
                    return refuse(
                        "detached originals do not survive — leave the recovery name in place and report",
                    )
                }
                const path = join(
                    request.contextDirectory,
                    `${request.generation}${RECOVERY_SUFFIX}`,
                )
                assertLexicallyInside(request.logRoot, path)
                // A Boolean is insufficient under concurrency: between (e) and
                // this cleanup a peer may unlink and re-create the pathname, so
                // compare the captured identity rather than a flag.
                const current = await readIdentity(path)
                if (current === null) {
                    return refuse(
                        "recovery name is absent or its identity is unavailable — reclassify and report",
                    )
                }
                if (
                    current.dev !== request.provenance.dev ||
                    current.ino !== request.provenance.ino
                ) {
                    return refuse(
                        "recovery name identity no longer matches the object promoted at (e) — reclassify and report",
                    )
                }
                return await unlinkConfined(request.logRoot, path)
            }

            case "wrong-object-occupant": {
                if (!isValidGeneration(request.generation)) {
                    return refuse(`generation does not parse: ${request.generation}`)
                }
                assertContextDirectory(request.logRoot, request.contextDirectory)
                const path = join(
                    request.contextDirectory,
                    `${request.generation}${RECOVERY_SUFFIX}`,
                )
                assertLexicallyInside(request.logRoot, path)
                if (
                    comparable(request.finalPath) !==
                    comparable(join(request.contextDirectory, `${request.generation}${ARCHIVE_SUFFIX}`))
                ) {
                    return refuse("repair requires the authoritative final for the same generation")
                }
                const finalIdentity = await readIdentity(request.finalPath)
                if (finalIdentity === null) {
                    return refuse(
                        "no authoritative final identity — fail closed rather than repair on a guess",
                    )
                }
                const occupant = await readIdentity(path)
                if (occupant === null) {
                    return refuse(
                        "occupant identity is unavailable or zero — fail closed, never treat as established sameness",
                    )
                }
                // A correctly paired copy is by definition not a different
                // object, so this rule cannot reach a published-generation
                // recovery name. Expiry remains its only unlink.
                if (sameObject(occupant, finalIdentity)) {
                    return refuse(
                        "occupant is the same object as its final — a published-generation recovery name is unlinked only by expiry",
                    )
                }
                return await unlinkConfined(request.logRoot, path)
            }

            case "archive": {
                if (!isValidGeneration(request.generation)) {
                    return refuse(`generation does not parse: ${request.generation}`)
                }
                assertContextDirectory(request.logRoot, request.contextDirectory)
                const denial = authorizationSatisfied(request.authorization, request.generation)
                if (denial !== null) return refuse(`expiry not authorized — ${denial}`)
                const path = join(request.contextDirectory, `${request.generation}${ARCHIVE_SUFFIX}`)
                assertLexicallyInside(request.logRoot, path)
                return await unlinkConfined(request.logRoot, path)
            }

            case "staging-directory": {
                if (parseStagingDirectoryName(request.name) === null) {
                    return refuse(`not <sessionId>.<uuid> grammar: ${request.name}`)
                }
                if (comparable(request.stagingRoot) !== comparable(join(request.logRoot, STAGING_DIRNAME))) {
                    return refuse(`not the staging root: ${request.stagingRoot}`)
                }
                const path = join(request.stagingRoot, request.name)
                assertLexicallyInside(request.logRoot, path)
                try {
                    await assertExistingPathConfined(request.logRoot, path)
                    const entries = await readdir(path)
                    // Only when already empty. A staging directory holding a
                    // detached original is never removed — the hard floor.
                    if (entries.length > 0) {
                        return refuse(`staging directory is not empty (${entries.length} entries)`)
                    }
                    await rmdir(path)
                    return { status: "removed" }
                } catch (error) {
                    if (isErrno(error, "ENOENT")) return { status: "absent" }
                    return refuse(error instanceof Error ? error.message : String(error))
                }
            }

            case "lock": {
                const path = join(request.logRoot, SWEEP_LOCK_FILENAME)
                assertLexicallyInside(request.logRoot, path)
                try {
                    await unlink(path)
                    return { status: "removed" }
                } catch (error) {
                    if (isErrno(error, "ENOENT")) return { status: "absent" }
                    return refuse(error instanceof Error ? error.message : String(error))
                }
            }

            default: {
                const exhaustive: never = request
                return refuse(`unknown removal class: ${JSON.stringify(exhaustive)}`)
            }
        }
    } catch (error) {
        return refuse(error instanceof Error ? error.message : String(error))
    }
}

export { readIdentity }
export type { Identity }
