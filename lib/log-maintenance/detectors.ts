import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { ARCHIVE_SUFFIX, formatSnapshotKey, parseArchiveName } from "../log-paths"
import { readArchiveHeaderIndex } from "./archive-verifier"
import { assertExistingPathConfined, assertLexicallyInside } from "./path-confinement"

/**
 * Backdating detectors (D-21, D-22).
 *
 * **All three retain and report; none deletes on suspicion.** Backdating above
 * the floor is a disclosed, accepted residual, not an open defect: a backward
 * clock step makes a file written today claim to be months old, and filename,
 * mtime and creation metadata all derive from the same compromised clock.
 * Detecting the general case would require trusted external time or persisted
 * per-file creation provenance, both outside the accepted scope — so the design
 * reports what it can rather than claiming closure.
 */

export interface DuplicateInteriorKey {
    frameName: string
    generations: string[]
}

/**
 * The **post-publication** duplicate-key scan (T-73) — the barrier the
 * pre-publication scan cannot be.
 *
 * D-19 detects *endpoint* collisions via `EEXIST` on a final name. Two
 * generations sharing an **interior** key but differing at their endpoints
 * (`<K>__<L>` versus `<K>__<K>`) never collide there, so D-19 is structurally
 * blind to them. The pre-publication membership comparison also races: two
 * sweepers can both complete it before either new final exists. Final links
 * linearize, so a *fresh* scan after the link closes what the earlier one
 * cannot.
 *
 * Reads the **uncompressed header index only** — no frame is decompressed — so
 * it is cheap enough to run before and after every publication, and it writes
 * no new per-generation state.
 */
export async function findDuplicateInteriorKeys(
    logRoot: string,
    contextDirectory: string,
    sessionId: string,
): Promise<DuplicateInteriorKey[]> {
    await assertExistingPathConfined(logRoot, contextDirectory)
    const owners = new Map<string, string[]>()

    for (const entry of await readdir(contextDirectory, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        const parsed = parseArchiveName(entry.name)
        if (parsed === null || parsed.sessionId !== sessionId) continue
        const path = join(contextDirectory, entry.name)
        assertLexicallyInside(logRoot, path)
        let manifest
        try {
            manifest = (await readArchiveHeaderIndex(path)).manifest
        } catch {
            // An unreadable archive is dispositioned by the caller's own
            // identity-collision path; it is not a duplicate-key finding.
            continue
        }
        const generation = entry.name.slice(0, -ARCHIVE_SUFFIX.length)
        for (const file of manifest.files) {
            const holders = owners.get(file.name) ?? []
            if (!holders.includes(generation)) holders.push(generation)
            owners.set(file.name, holders)
        }
    }

    const duplicates: DuplicateInteriorKey[] = []
    for (const [frameName, generations] of owners) {
        if (generations.length > 1) {
            duplicates.push({ frameName, generations: [...generations].sort() })
        }
    }
    return duplicates.sort((left, right) =>
        left.frameName < right.frameName ? -1 : left.frameName > right.frameName ? 1 : 0,
    )
}

export interface CorpusAnomaly {
    kind: "high-water" | "future-key"
    sessionId: string
    name: string
    detail: string
}

export interface KeyAnomalyInput {
    sessionId: string
    /** Raw snapshot keys currently live in the session directory. */
    liveKeys: readonly string[]
    /** The greatest `<lastKey>` across that session's existing archives. */
    maxArchivedLastKey: string | null
    now: Date
}

/**
 * Two detectors that each cost one comparison over data the sweeper is already
 * loading, add no per-generation state, and **retain rather than delete**.
 *
 * `high-water` (T-74): for a resumed session, a raw snapshot whose key is at or
 * below that session's maximum archived `lastKey` — non-monotonic, so either a
 * backward clock step or genuine key reuse. Flagged and retained; never archived
 * silently and never expired.
 *
 * `future-key` (T-75): a filename timestamp later than the sweep's wall time.
 *
 * The honest limit, asserted as a negative in T-75: an old-but-plausible
 * backdated key that neither overlaps the session's archived history nor is
 * future-dated is **not** detected, and the design says so rather than claiming
 * closure.
 */
export function detectKeyAnomalies(input: KeyAnomalyInput): CorpusAnomaly[] {
    const anomalies: CorpusAnomaly[] = []
    const nowKey = formatSnapshotKey(input.now)

    for (const key of input.liveKeys) {
        if (input.maxArchivedLastKey !== null && key <= input.maxArchivedLastKey) {
            anomalies.push({
                kind: "high-water",
                sessionId: input.sessionId,
                name: `${key}.json`,
                detail: `key is at or below the session's archived high-water mark ${input.maxArchivedLastKey}`,
            })
        }
        if (key > nowKey) {
            anomalies.push({
                kind: "future-key",
                sessionId: input.sessionId,
                name: `${key}.json`,
                detail: `key is later than the sweep's wall time ${nowKey}`,
            })
        }
    }
    return anomalies
}
