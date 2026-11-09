import { randomUUID } from "node:crypto"
import { flushLogs } from "../../logger"

/** Resources owned by one Location activation, never by the shared service PID. */
export class Activation {
    readonly token = randomUUID()
    private timers = new Set<ReturnType<typeof setTimeout>>()
    private locks = new Set<{ release(): Promise<void> }>()
    private pending = new Set<Promise<unknown>>()
    private cleanup?: Promise<void>
    closed = false

    /** `unref`: the timer alone does not keep the process alive (a long maintenance due-check). */
    readonly defer = (callback: () => void, milliseconds: number, unref = false): void => {
        if (this.closed) return
        const timer = setTimeout(() => {
            this.timers.delete(timer)
            if (!this.closed) callback()
        }, milliseconds)
        if (unref) timer.unref?.()
        this.timers.add(timer)
    }

    ownLock(lock: { release(): Promise<void> }): void {
        this.locks.add(lock)
    }

    forgetLock(lock: { release(): Promise<void> }): void {
        this.locks.delete(lock)
    }

    track<T>(promise: Promise<T>): Promise<T> {
        this.pending.add(promise)
        void promise.finally(() => this.pending.delete(promise)).catch(() => {})
        return promise
    }

    close(): void {
        this.closed = true
        for (const timer of this.timers) clearTimeout(timer)
        this.timers.clear()
    }

    dispose(): Promise<void> {
        if (this.cleanup) return this.cleanup
        this.close()
        this.cleanup = (async () => {
            // A maintenance task must finish before its exclusion lock is released.
            while (this.pending.size) await Promise.allSettled([...this.pending])
            await Promise.allSettled([...this.locks].map((lock) => lock.release()))
            this.locks.clear()
            // TODO(C-9): event-time Core commits replace v1 sidecar save draining.
            await flushLogs()
        })()
        return this.cleanup
    }
}
