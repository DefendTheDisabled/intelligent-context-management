// Controlled-helper tests for the A4 harness's finishing-seed census (recheck 7d0f13d8 R1).
// Run: node --import tsx --test testing/icm3-a4/core/seed-census.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"
import { createSeedCensus, type SeedMember } from "./seed-census"

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done }); return { promise, resolve } }
/** A pool whose members can be added, removed (as disposal removes them) and given seeds. */
function pool() {
    const members = new Set<SeedMember & { seeds: Promise<void>[] }>()
    const add = () => {
        const member = { seeds: [] as Promise<void>[], finishing() { return [...this.seeds] } }
        members.add(member)
        return member
    }
    return { members: () => [...members], add, remove: (member: any) => members.delete(member) }
}
const track = (seed: { promise: Promise<void>; resolve: () => void }, member: { seeds: Promise<void>[] }) => {
    member.seeds.push(seed.promise)
    seed.promise.then(() => { member.seeds.splice(member.seeds.indexOf(seed.promise), 1) })
}

test("seed census: no work drains at once, normally", async () => {
    const p = pool(); p.add()
    const r = await createSeedCensus(p.members).drain(1000)
    assert.deepEqual({ normal: r.normal, forced: r.forced, observed: r.observed, supported: r.supported }, { normal: true, forced: 0, observed: 0, supported: true })
})

test("seed census: an already-pending seed is waited for", async () => {
    const p = pool(), m = p.add(), seed = deferred()
    track(seed, m)
    const census = createSeedCensus(p.members)
    setTimeout(seed.resolve, 30)
    const r = await census.drain(2000)
    assert.equal(r.normal, true)
    assert.equal(r.outstandingAtStart, 1)
    assert.ok(r.drainedMs >= 20)
})

test("seed census: a seed started during the wait (the heap case) is included; normal only once it settles", async () => {
    const p = pool(), m = p.add(), first = deferred(), late = deferred()
    track(first, m)
    const census = createSeedCensus(p.members)
    // The late seed starts while the first is being waited for, and settles later.
    first.promise.then(() => { track(late, m); setTimeout(late.resolve, 40) })
    setTimeout(first.resolve, 20)
    const r = await census.drain(2000)
    assert.equal(r.normal, true)
    assert.equal(r.observed, 2, "the late seed was observed")
    assert.equal(census.pending().length, 0)
})

test("seed census: a seed started by a draining hook whose member then leaves the pool is still drained", async () => {
    const p = pool(), m = p.add(), seed = deferred()
    const census = createSeedCensus(p.members)
    census.observe() // the program's end: nothing yet
    // A hook still draining at teardown starts a seed; the harness observes at that hook's settlement; then disposal
    // removes the member before the end drain runs.
    track(seed, m)
    census.observe()
    p.remove(m)
    setTimeout(seed.resolve, 30)
    const r = await census.drain(2000)
    assert.equal(r.normal, true, "the remembered seed was waited for although its member is gone")
    assert.equal(r.observed, 1)
    // Control: without the observation at the hook's settlement, the removed member's seed is invisible.
    const p2 = pool(), m2 = p2.add(), seed2 = deferred()
    const blind = createSeedCensus(p2.members)
    blind.observe()
    track(seed2, m2)
    p2.remove(m2)
    const r2 = await blind.drain(200)
    assert.equal(r2.observed, 0, "control: a seed never observed cannot be drained (hence the observation points)")
    seed2.resolve()
})

test("seed census: a seed that outlives the bounded drain is reported forced, never normal", async () => {
    const p = pool(), m = p.add(), seed = deferred()
    track(seed, m)
    const r = await createSeedCensus(p.members).drain(50)
    assert.equal(r.normal, false)
    assert.equal(r.forced, 1)
    seed.resolve()
})

test("seed census: members without finishing() (older builds) report unsupported", async () => {
    const r = await createSeedCensus(() => [{}]).drain(10)
    assert.equal(r.supported, false)
    assert.equal(r.normal, true)
})
