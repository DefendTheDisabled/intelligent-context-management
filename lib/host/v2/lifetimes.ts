import type { Session } from "@opencode/schema/session"

/** CP-ctx-103 A2: one ICM lifetime per session at a time, numbered within this activation.
 *
 * A lifetime ends when ICM sets its entry aside (`end`), or when a Core view shows another owner, or an enrollment newer
 * than any this activation has seen for the session (`observe`, from the activation's one view wrapper). The second rule
 * covers sessions with no entry yet: a cold preparation built from an earlier enrollment is an ended lifetime's work.
 * A view older than the newest seen is a stale read and ends nothing.
 *
 * Work captures `token(id)` when it begins, before its first await, and writes to a `LifetimeCells` holder under that
 * token only. A write or delete under an ended lifetime's token does nothing, and a read sees only the current
 * lifetime's value, so work that outlives its lifetime cannot reach its successor's state, whatever its code checks.
 * Never pass a token read after an await: that is the successor's. */
export type LifetimeToken = number

export interface SessionLifetimes {
    token(id: Session.ID | string): LifetimeToken
    current(id: Session.ID | string, token: LifetimeToken): boolean
    /** Ends the current lifetime when `view` shows another owner or a newer enrollment; says which. */
    observe(id: Session.ID | string, view: { readonly owner?: unknown; readonly enrolledSeq?: unknown }): "not-managing" | "returned" | undefined
    end(id: Session.ID | string): void
    /** Whether the newest view seen shows another owner (CP-ctx-103 R9: no restoration is attempted for it). */
    foreign(id: Session.ID | string): boolean
}

type Lifetime = { generation: number; enrolled?: number; foreign: boolean }

export function createSessionLifetimes(): SessionLifetimes {
    // The registry itself: a generation and the newest enrollment seen, per session (allowlisted holder).
    const sessions = new Map<string, Lifetime>()
    const of = (id: string) => {
        let lifetime = sessions.get(id)
        if (!lifetime) sessions.set(id, lifetime = { generation: 0, foreign: false })
        return lifetime
    }
    return {
        token: (id) => of(id).generation,
        current: (id, token) => of(id).generation === token,
        observe(id, view) {
            const lifetime = of(id)
            const seq = typeof view.enrolledSeq === "number" ? view.enrolledSeq : undefined
            if (seq !== undefined && lifetime.enrolled !== undefined && seq < lifetime.enrolled) return undefined
            if (view.owner !== undefined && view.owner !== "icm") {
                if (seq !== undefined) lifetime.enrolled = seq
                if (!lifetime.foreign) { lifetime.foreign = true; lifetime.generation++ }
                return "not-managing"
            }
            if (seq === undefined) return undefined
            const newer = lifetime.foreign || (lifetime.enrolled !== undefined && seq > lifetime.enrolled)
            lifetime.enrolled = seq
            lifetime.foreign = false
            if (!newer) return undefined
            lifetime.generation++
            return "returned"
        },
        end(id) { of(id).generation++ },
        foreign: (id) => sessions.get(id)?.foreign === true,
    }
}

// Activation wiring only: the registry of the observed context a holder was given (handover.ts creates it), or, for a
// context no activation wraps (a unit test's), one that only `end` advances.
const registries = new WeakMap<object, SessionLifetimes>()
export function bindSessionLifetimes(context: object, lifetimes: SessionLifetimes): void { registries.set(context, lifetimes) }
export function sessionLifetimes(context: object): SessionLifetimes {
    let lifetimes = registries.get(context)
    if (!lifetimes) registries.set(context, lifetimes = createSessionLifetimes())
    return lifetimes
}

/** A session-keyed holder whose values belong to the lifetime that wrote them (CP-ctx-103 A2). */
export class LifetimeCells<V> {
    private readonly cells = new Map<string, { readonly token: LifetimeToken; readonly value: V }>()
    constructor(private readonly lifetimes: SessionLifetimes) {}
    get(id: Session.ID | string): V | undefined {
        const cell = this.cells.get(id)
        if (!cell) return undefined
        if (this.lifetimes.current(id, cell.token)) return cell.value
        this.cells.delete(id)
        return undefined
    }
    has(id: Session.ID | string): boolean { return this.get(id) !== undefined }
    /** Writes only while `token` is the current lifetime's; reports whether it did. */
    set(id: Session.ID | string, token: LifetimeToken, value: V): boolean {
        if (!this.lifetimes.current(id, token)) return false
        this.cells.set(id, { token, value })
        return true
    }
    /** Deletes only a value written under `token`. */
    delete(id: Session.ID | string, token: LifetimeToken): void {
        if (this.cells.get(id)?.token === token) this.cells.delete(id)
    }
    /** The lifecycle's own discard (set-aside, dispose): whatever the lifetime. */
    forget(id: Session.ID | string): void { this.cells.delete(id) }
    clear(): void { this.cells.clear() }
}
