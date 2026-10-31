// CP-ctx-074 M1c: evidence check of the proposed scalar clamp, not ICM's reset implementation.
// Uses the accepted C0 export and its real-schema decoder; no host/runtime/model calls.
import assert from "node:assert/strict"
import { createFake } from "../.c0/packages/core/test/acf/context/fake.ts"
import { fixtureRows, decodeRow, facts } from "../.c0/packages/core/test/acf/context/suite.ts"
import { createIcmV2State } from "../lib/host/v2/state.ts"

const rootID = "ses_marker_root"
const parentID = "ses_marker_parent"
const childID = "ses_marker_child"
const base = fixtureRows().filter((row) => row.seq <= 7)
const completed = fixtureRows().find((row) => row.message.type === "compaction" && row.message.status === "completed").message
const wall = 1_800_000_000_000
function compaction(seq, created = wall) {
    const { metadata: _unused, ...message } = completed
    return {
        seq,
        message: decodeRow({
            ...message,
            id: `msg_marker_${seq}`,
            time: { ...message.time, created, ...("completed" in message.time ? { completed: created + 1 } : {}) },
        }),
    }
}
async function root(withEarlierCompaction) {
    const core = createFake([
        ...base,
        ...(withEarlierCompaction ? [compaction(8)] : []),
        compaction(100, wall + (withEarlierCompaction ? 1000 : -1000)),
    ], { sessionID: rootID })
    await core.domain.register({
        owner: "icm", api: 1, owns: async () => true,
        hooks: {
            preRender: async () => {}, project: async () => ({ figure: 0, overTrigger: false }),
            floor: async () => ({}), prepared: async () => {}, lifecycle: async () => {},
        },
    })
    assert.equal(await core.drive.enroll(facts(0, rootID)), true)
    const view = await core.domain.view(rootID, { presented: false })
    // C0 deliberately treats the blob as opaque. New fields here are the proposed
    // decision inputs, not a claim that the production ICM codec implements them.
    const state = { ...createIcmV2State(), accumulationEpochStart: 100, compactionProcessedSeq: 100, writerSessionID: rootID }
    assert.equal((await core.domain.commit(rootID, {
        base: view.revision, records: [], author: { kind: "operator" }, state: { version: 1, blob: state },
    })).ok, true)
    return core
}
function fork(core, sessionID, through) {
    const result = core.drive.fork({ sessionID, eventID: `evt_${sessionID}`, through })
    return createFake([], { sessionID, snapshot: result.snapshot })
}
async function observation(core, sessionID) {
    const view = await core.domain.view(sessionID, { presented: false, boundary: "latest" })
    const bodies = await core.domain.bodies(sessionID, undefined, { presented: false })
    return { view, bodies }
}
function decision({ view, bodies }, through = view.fork?.through) {
    const state = view.state.blob
    let marker = state.compactionProcessedSeq
    if (state.writerSessionID !== childID && view.fork) {
        const copied = new Set(view.rows.filter((row) => row.seq <= through).map((row) => row.id))
        const completed = bodies.filter((row) => copied.has(row.id) && row.type === "compaction" && row.status === "completed")
        const seqs = new Map(view.rows.map((row) => [row.id, row.seq]))
        const latest = completed.reduce((max, row) => Math.max(max, seqs.get(row.id)), -1)
        marker = latest < 0 ? null : Math.min(marker ?? -1, latest)
    }
    const boundary = view.population.boundary
    const hasCompleted = view.rows.some((row) => row.type === "compaction" && row.seq === boundary &&
        bodies.some((body) => body.id === row.id && body.type === "compaction" && body.status === "completed"))
    return { marker, reset: hasCompleted && boundary > (marker ?? -1) }
}

// The commissioned direct prefix/full cases discriminate correctly.
const directRoot = await root(false)
const direct = []
for (const through of [7, 100]) {
    const core = fork(directRoot, childID, through)
    assert.equal(decision(await observation(core, childID)).reset, false, "no new completed compaction")
    const seq = core.drive.snapshot().clock + 1
    core.drive.append(compaction(seq, wall + 2000))
    const current = await observation(core, childID)
    assert.equal(decision(current).reset, true)
    direct.push({ through, newCompaction: seq, ...decision(current) })
}

// A: compaction8 was copied from the root and covered by its reset at100.
// B: the parent copied only through7, missed its fork callback, then completed8
// without an ICM reset before forking again. The descendant's callback is missed too.
const aParent = fork(await root(true), parentID, 8)
const bParent = fork(await root(false), parentID, 7)
assert.equal(bParent.drive.snapshot().clock + 1, 8)
bParent.drive.append(compaction(8))
const a = await observation(fork(aParent, childID, 8), childID)
const b = await observation(fork(bParent, childID, 8), childID)
assert.deepEqual(a.view.fork, { parent: parentID, through: 8 })
assert.deepEqual(a.view, b.view)
assert.deepEqual(a.bodies, b.bodies)
assert.deepEqual(decision(a), { marker: 8, reset: false })
assert.deepEqual(decision(b), { marker: 8, reset: false })
assert.notDeepEqual(aParent.drive.snapshot().fork, bParent.drive.snapshot().fork)
// The same decision path discriminates when supplied the cumulative state-copy
// horizon. That fact is not in the current child's public readback.
assert.equal(decision(a, Math.min(a.view.fork.through, aParent.drive.snapshot().fork.through)).reset, false)
assert.equal(decision(b, Math.min(b.view.fork.through, bParent.drive.snapshot().fork.through)).reset, true)
console.log(JSON.stringify({
    direct,
    nested: {
        currentViewEqual: true, currentBodiesEqual: true,
        fork: a.view.fork, inheritedWriter: a.view.state.blob.writerSessionID,
        marker: 100, latestCompleted: a.view.population.boundary,
        a: { parentFork: aParent.drive.snapshot().fork, resetOwed: false, proposed: decision(a) },
        b: { parentFork: bParent.drive.snapshot().fork, resetOwed: true, proposed: decision(b) },
    },
}, null, 2))
