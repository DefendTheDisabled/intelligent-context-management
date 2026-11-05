import assert from "node:assert/strict"
import { test } from "node:test"
import { Activation } from "../lib/host/v2/activation"
import { createActivationWarning } from "../lib/host/v2/operator"

test("M2b warning lifetime: admission is nonblocking and disposal owns delivery", async () => {
    const activation = new Activation()
    let release!: () => void
    const slow = new Promise<void>((resolve) => { release = resolve })
    let sent = 0, disposed = false
    const warn = createActivationWarning(activation, async () => { sent++; await slow }, (error) => assert.fail(String(error)))
    await warn({ title: "ICM", message: "slow", variant: "warning" })
    assert.equal(sent, 1)
    const cleanup = activation.dispose().then(() => { disposed = true })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(disposed, false)
    await warn({ title: "ICM", message: "after close", variant: "warning" })
    assert.equal(sent, 1, "closed activation admits no RPC")
    release()
    await cleanup
    assert.equal(disposed, true)
})

test("M2b warning lifetime: rejected and synchronously throwing delivery are contained", async () => {
    for (const send of [() => Promise.reject(new Error("reject")), () => { throw new Error("sync") }]) {
        const activation = new Activation()
        const failures: unknown[] = []
        const warn = createActivationWarning(activation, send, (error) => { failures.push(error) })
        await warn({ title: "ICM", message: "failed", variant: "warning" })
        await activation.dispose()
        assert.equal(failures.length, 1)
    }
})
