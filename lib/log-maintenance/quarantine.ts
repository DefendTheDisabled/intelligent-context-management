import { readFile } from "node:fs/promises"
import { atomicReplaceJson, quarantinePath } from "./sweep-state"
import { isErrno } from "./path-confinement"

/**
 * The quarantine registry (C-27, §5.3.5) — durable, per-generation, alarming.
 *
 * A generation is quarantined only after an archive attempt was actually **made
 * and failed**; age alone never quarantines. **Nothing in the design ever
 * deletes a quarantined original**: the correct response to a growing registry
 * is retry, alarm, and operator action, never unverified deletion, which would
 * recreate B-1 exactly.
 *
 * Registry failure is an **observability defect, not a safety defect**. No
 * snapshot is at risk when a write fails or an update is lost: eligibility is
 * recomputed from the filesystem rather than from the registry, so a failed
 * generation remains live or in discoverable staging and is retried on the next
 * sweep. What is lost is visibility of the failure, temporarily — which is why
 * this registry is rebuilt from the staging and live state actually present at
 * sweep start, keeping the filesystem the authority and the registry a derived
 * view.
 */

export type QuarantineReasonCode =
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

export class QuarantineRegistry {
    private readonly entries = new Map<string, QuarantineEntry>()
    private countAtLoad = 0
    private changed = false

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
                typeof parsed === "object" && parsed !== null && Array.isArray((parsed as any).entries)
                    ? ((parsed as any).entries as unknown[])
                    : []
            for (const candidate of list) {
                if (isEntry(candidate)) registry.entries.set(candidate.generation, candidate)
            }
        } catch {
            // Same disposition as absent.
        }
        registry.countAtLoad = registry.entries.size
        return registry
    }

    record(input: QuarantineInput): void {
        const existing = this.entries.get(input.generation)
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
        if (this.entries.delete(generation)) this.changed = true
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

    /** High-salience while nonempty, escalating when the registry grows. */
    warning(): string | null {
        if (this.entries.size === 0) return null
        const grew = this.entries.size > this.countAtLoad
        const lead = grew
            ? `ESCALATING: quarantined generations grew from ${this.countAtLoad} to ${this.entries.size}`
            : `WARNING: ${this.entries.size} quarantined generation(s)`
        const detail = this.list()
            .slice(0, 5)
            .map((entry) => `${entry.generation} (${entry.reasonCode}, attempts=${entry.attempts})`)
            .join("; ")
        return `${lead} — originals are retained and never deleted; retry and operator action required. ${detail}`
    }

    async save(logRoot: string, onFailure?: (message: string) => void): Promise<void> {
        if (!this.changed) return
        try {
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
