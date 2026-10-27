import { readFile } from "node:fs/promises"
import { atomicReplaceJson, quarantinePath } from "./sweep-state"
import { isErrno } from "./path-confinement"
import { parseSnapshotName } from "../log-paths"

/**
 * The quarantine registry (C-27, §5.3.5) — durable, per-generation, alarming.
 *
 * Observations do not establish current raw/archive presence. Verified byte,
 * pair and survivor gates protect data independently of this whole-file view.
 * Overlapping saves can lose/resurrect entries: surviving contradictions are
 * re-derived; retryable observations clear only through verified completion.
 */

export type QuarantineReasonCode =
    | "io-failure"
    /** An archive attempt was made and failed. */
    | "archive-attempt-failed"
    /**
     * D-19: `EEXIST` with a differing manifest, an unreadable existing archive,
     * or a duplicate interior frame name detected by the membership comparison.
     */
    | "archive-identity-collision"
    /** D-20, §5.3.7 row 8: a malformed or unclassifiable staging entry. */
    | "malformed-staging-entry"

export interface QuarantineEntry {
    generation: string
    sessionId: string
    firstKey: string
    lastKey: string
    /** `live-directory`, or the staging path holding the detached originals. */
    location: string
    bytes: number
    ageDays: number
    attempts: number
    firstFailureAt: string
    lastFailureAt: string
    reasonCode: QuarantineReasonCode
    reason: string
}

export interface QuarantineInput {
    generation: string
    sessionId: string
    firstKey: string
    lastKey: string
    location: string
    bytes: number
    ageDays: number
    reasonCode: QuarantineReasonCode
    reason: string
    at: Date
}

function isEntry(value: unknown): value is QuarantineEntry {
    if (typeof value !== "object" || value === null) return false
    const record = value as Record<string, unknown>
    return typeof record.generation === "string" && typeof record.reasonCode === "string"
}

function retryable(entry: QuarantineEntry | undefined): boolean {
    if (entry?.reasonCode === "io-failure") return true
    if (entry?.reasonCode !== "malformed-staging-entry" || typeof entry.reason !== "string")
        return false
    const match =
        /^([1-9]\d*) surviving original\(s\) diverge from the archived frame of the same name — ([\s\S]+)$/.exec(
            entry.reason,
        )
    const names = match?.[2]
        .split("; ")
        .map((part) => /^([^:]+): unreadable \([\s\S]*\)$/.exec(part)?.[1])
    return (
        names !== undefined &&
        names.length === Number(match![1]) &&
        new Set(names).size === names.length &&
        names.every((name) => name !== undefined && parseSnapshotName(name) !== null)
    )
}

export class QuarantineRegistry {
    private readonly entries = new Map<string, QuarantineEntry>()
    private changed = false
    private readonly cleared = new Map<string, string>()

    static async load(logRoot: string): Promise<QuarantineRegistry> {
        const registry = new QuarantineRegistry()
        let raw: string
        try {
            raw = await readFile(quarantinePath(logRoot), "utf8")
        } catch (error) {
            if (!isErrno(error, "ENOENT")) {
                // Unreadable is treated exactly as absent: the filesystem is the
                // authority and every entry is re-derived from a repeated failure.
                return registry
            }
            return registry
        }
        try {
            const parsed = JSON.parse(raw) as unknown
            const list =
                typeof parsed === "object" &&
                parsed !== null &&
                Array.isArray((parsed as any).entries)
                    ? ((parsed as any).entries as unknown[])
                    : []
            for (const candidate of list) {
                if (isEntry(candidate)) registry.entries.set(candidate.generation, candidate)
            }
        } catch {
            // Same disposition as absent.
        }
        return registry
    }

    record(input: QuarantineInput): void {
        const existing = this.entries.get(input.generation)
        if (existing && !retryable(existing) && input.reasonCode === "io-failure") return
        const at = input.at.toISOString()
        this.entries.set(input.generation, {
            generation: input.generation,
            sessionId: input.sessionId,
            firstKey: input.firstKey,
            lastKey: input.lastKey,
            location: input.location,
            bytes: input.bytes,
            ageDays: input.ageDays,
            attempts: (existing?.attempts ?? 0) + 1,
            firstFailureAt: existing?.firstFailureAt ?? at,
            lastFailureAt: at,
            reasonCode: input.reasonCode,
            reason: input.reason,
        })
        this.changed = true
    }

    /** Entries clear automatically on a later successful archive. */
    clear(generation: string): void {
        const entry = this.entries.get(generation)
        if (entry) this.cleared.set(generation, `${entry.reasonCode}\0${entry.reason}`)
        if (this.entries.delete(generation)) this.changed = true
    }

    isRetryable(generation: string): boolean {
        return retryable(this.entries.get(generation))
    }

    has(generation: string): boolean {
        return this.entries.has(generation)
    }

    list(): QuarantineEntry[] {
        return [...this.entries.values()].sort((left, right) =>
            left.generation < right.generation ? -1 : left.generation > right.generation ? 1 : 0,
        )
    }

    get size(): number {
        return this.entries.size
    }

    /** This invocation's observations, not consistent global growth history. */
    warning(): string | null {
        if (this.entries.size === 0) return null
        const detail = this.list()
            .slice(0, 5)
            .map((entry) => `${entry.generation} (${entry.reasonCode}, attempts=${entry.attempts})`)
            .join("; ")
        return `WARNING: ${this.entries.size} quarantined generation(s) — unresolved quarantine observations remain. Run icm-cmd log-sweep --status and inspect the archive reader's sessions report; do not delete originals to clear an observation. ${detail}`
    }

    async save(logRoot: string, onFailure?: (message: string) => void): Promise<void> {
        if (!this.changed) return
        try {
            // Best-effort narrowing only: this is not compare-and-swap.
            for (const entry of (await QuarantineRegistry.load(logRoot)).list()) {
                if (this.cleared.get(entry.generation) === `${entry.reasonCode}\0${entry.reason}`)
                    continue
                const own = this.entries.get(entry.generation)
                if (!own || (retryable(own) && !retryable(entry)))
                    this.entries.set(entry.generation, entry)
            }
            await atomicReplaceJson(logRoot, quarantinePath(logRoot), {
                version: 1,
                entries: this.list(),
            })
            this.changed = false
        } catch (error) {
            // Observability defect, not a safety defect.
            onFailure?.(
                `quarantine registry write failed (generations remain retained and discoverable): ${error instanceof Error ? error.message : String(error)}`,
            )
        }
    }
}
