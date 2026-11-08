// Author: Partner-Opus 2026-11-08T05:20-06:00
// Gap Phase 2 recheck 7d0f13d8 R1: a harness census of G5's finishing seeds (detached promises outside every
// budgeted hook), exposed read-only by row-index pool members' `finishing()`. A frozen census misses seeds started
// later (during a heap wait, or by a hook still draining at teardown, whose member can leave the pool on disposal),
// so the census is OBSERVED repeatedly while work is observable: the run's probe tick, every own-hook settlement and
// the program's end. A seed seen once is remembered until it settles. Nothing here touches ICM's behaviour.
export interface SeedMember { finishing?(): Promise<void>[] }
export interface SeedDrain {
    /** Whether any member exposes finishing() (builds before gap Phase 2 do not). */
    readonly supported: boolean
    /** Seeds observed over the census's lifetime, and still pending when the drain began. */
    readonly observed: number
    readonly outstandingAtStart: number
    readonly drainedMs: number
    /** Seeds still pending when the bounded drain gave up. */
    readonly forced: number
    /** True only when no observed seed was pending at the end and a final observation found none new. */
    readonly normal: boolean
}
export function createSeedCensus(members: () => readonly SeedMember[], now: () => number = () => performance.now()) {
    const seen = new Map<Promise<void>, boolean>()
    let supported = false
    const observe = () => {
        for (const member of members()) {
            if (typeof member.finishing !== "function") continue
            supported = true
            for (const seed of member.finishing()) {
                if (seen.has(seed)) continue
                seen.set(seed, false)
                const done = () => { seen.set(seed, true) }
                seed.then(done, done)
            }
        }
    }
    const pending = () => [...seen].filter(([, done]) => !done).map(([seed]) => seed)
    /** Wait (bounded) until every observed seed has settled, observing again after each wait, so seeds started while
     * waiting are included. Never reports normal while a seen or newly observed seed is pending. */
    const drain = async (budgetMs: number): Promise<SeedDrain> => {
        const start = now()
        observe()
        const outstandingAtStart = pending().length
        for (;;) {
            const waiting = pending()
            if (!waiting.length) {
                observe()
                if (!pending().length) return { supported, observed: seen.size, outstandingAtStart, drainedMs: Math.round(now() - start), forced: 0, normal: true }
                continue
            }
            const left = budgetMs - (now() - start)
            const settled = left > 0 && await Promise.race([Promise.allSettled(waiting).then(() => true),
                new Promise<false>((resolve) => setTimeout(() => resolve(false), left))])
            if (!settled) {
                observe()
                return { supported, observed: seen.size, outstandingAtStart, drainedMs: Math.round(now() - start), forced: pending().length, normal: false }
            }
        }
    }
    return { observe, pending, drain, supported: () => supported }
}
