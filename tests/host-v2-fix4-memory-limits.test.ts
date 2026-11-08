/** fix4 item 3 (director 2026-11-07; cost-fix D3 re-measure section 9): icm.jsonc `memoryLimits` sizes the
 * process-wide stored-row index pool and recovery-retention ceiling. "auto", the default, is 1.25% of total RAM (1% until
 * the gap Phase 2 re-measure)
 * clamped to 256 MiB-2 GiB; a number is bytes, honoured as given. Both live in the process coordination holder,
 * so the first activation that creates them sizes them. Validation and layering: fix4-memory-limits-config. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { totalmem } from "node:os"
import { memoryLimitBytes } from "../lib/config"
import { coordinationHolder } from "../lib/host/coordination"
import { harness } from "./host-v2-services-fixture"

const MiB = 1024 ** 2, GiB = 1024 ** 3
/** The rule, written independently of memoryLimitBytes: 1.25% (5/400) of total RAM, clamped to 256 MiB-2 GiB. */
const auto = (total: number) => Math.min(2 * GiB, Math.max(256 * MiB, Math.floor((total * 5) / 400)))

test("fix4 memory limits: auto is 1.25% of total RAM, clamped to 256 MiB-2 GiB; a number is honoured as given", () => {
    // Small: 1.25% is below the floor.
    assert.equal(memoryLimitBytes("auto", 8 * GiB), 256 * MiB)
    assert.equal(memoryLimitBytes("auto", 19 * GiB), 256 * MiB)
    assert.equal(memoryLimitBytes("auto", 20 * GiB), 256 * MiB, "the floor's boundary: 1.25% of 20 GiB is exactly 256 MiB")
    assert.equal(memoryLimitBytes("auto", 20 * GiB + 400), 256 * MiB + 5, "just above the floor's boundary")
    // Typical: 1.25%, no longer 1%.
    assert.equal(memoryLimitBytes("auto", 64 * GiB), Math.floor((64 * GiB * 5) / 400))
    assert.equal(memoryLimitBytes("auto", 64 * GiB), 858_993_459)
    assert.notEqual(memoryLimitBytes("auto", 64 * GiB), 687_194_767, "not the former 1%")
    assert.equal(memoryLimitBytes("auto", 61.38 * GiB) > 780 * MiB, true, "about 786 MiB on the measured 63 GB machine")
    // Large: 1.25% is above the ceiling.
    assert.equal(memoryLimitBytes("auto", 160 * GiB), 2 * GiB, "the ceiling's boundary: 1.25% of 160 GiB is exactly 2 GiB")
    assert.equal(memoryLimitBytes("auto", 160 * GiB - 400), 2 * GiB - 5, "just below the ceiling's boundary")
    assert.equal(memoryLimitBytes("auto", 512 * GiB), 2 * GiB)
    // This machine, by default; and an unset limit is auto.
    assert.equal(memoryLimitBytes("auto"), auto(totalmem()))
    assert.equal(memoryLimitBytes(undefined), auto(totalmem()))
    // A total RAM figure that is not a number falls to the floor rather than to nothing.
    assert.equal(memoryLimitBytes("auto", Number.NaN), 256 * MiB)
    // Explicit numbers are not clamped.
    assert.equal(memoryLimitBytes(64 * MiB, 512 * GiB), 64 * MiB)
    assert.equal(memoryLimitBytes(8 * GiB, 8 * GiB), 8 * GiB)
})

/** Runs with the holder's two process limits absent, as in a fresh process, and puts the originals back. */
async function freshProcessLimits<T>(run: () => Promise<T>): Promise<T> {
    const holder = coordinationHolder()
    const saved = { pool: holder.rowIndexPool, retention: holder.recoveryRetention }
    delete holder.rowIndexPool
    delete holder.recoveryRetention
    try { return await run() }
    finally { holder.rowIndexPool = saved.pool; holder.recoveryRetention = saved.retention }
}

test("fix4 memory limits: configured bytes size the process pool and ceiling when an activation first creates them; a later activation does not resize them", async () => {
    await freshProcessLimits(async () => {
        const a = await harness((config) => { config.memoryLimits = { rowIndexPoolBytes: 300 * MiB, recoveryRetentionBytes: 400 * MiB } },
            { rowIndex: true })
        try {
            assert.ok(a.rowIndexOn, "premise: the stored-row index is on")
            const holder = coordinationHolder()
            assert.equal(holder.rowIndexPool?.budgetBytes, 300 * MiB)
            assert.equal(holder.recoveryRetention?.ceilingBytes, 400 * MiB)
            const b = await harness((config) => { config.memoryLimits = { rowIndexPoolBytes: 900 * MiB, recoveryRetentionBytes: 900 * MiB } },
                { rowIndex: true })
            try {
                assert.equal(holder.rowIndexPool?.budgetBytes, 300 * MiB, "the first activation's pool stands")
                assert.equal(holder.recoveryRetention?.ceilingBytes, 400 * MiB, "the first activation's ceiling stands")
                assert.equal(holder.rowIndexPool?.members.size, 2, "both activations share the one pool")
            } finally { await b.close() }
        } finally { await a.close() }
    })
})

test("fix4 memory limits: by default both are auto, 1.25% of this machine's RAM within 256 MiB-2 GiB", async () => {
    await freshProcessLimits(async () => {
        const h = await harness(undefined, { rowIndex: true })
        try {
            const expected = auto(totalmem()), holder = coordinationHolder()
            assert.equal(holder.rowIndexPool?.budgetBytes, expected)
            assert.equal(holder.recoveryRetention?.ceilingBytes, expected)
            // Discriminates against the former fixed limits wherever 1.25% of RAM differs from them.
            if (expected !== 256 * MiB) assert.notEqual(holder.rowIndexPool?.budgetBytes, 256 * MiB)
            if (expected !== 512 * MiB) assert.notEqual(holder.recoveryRetention?.ceilingBytes, 512 * MiB)
        } finally { await h.close() }
    })
})

test("fix4 memory limits: with the stored-row index off, the retention ceiling is still sized and no pool is created", async () => {
    await freshProcessLimits(async () => {
        const h = await harness((config) => { config.memoryLimits = { rowIndexPoolBytes: 300 * MiB, recoveryRetentionBytes: 400 * MiB } },
            { rowIndex: false })
        try {
            assert.equal(h.rowIndexOn, false, "premise: the index is off")
            assert.equal(coordinationHolder().rowIndexPool, undefined)
            assert.equal(coordinationHolder().recoveryRetention?.ceilingBytes, 400 * MiB)
        } finally { await h.close() }
    })
})
