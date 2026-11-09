// Author: Partner-Opus 2026-11-09T05:10-06:00
// Q-AV (CP-106 v0.7, acf-main-v2 7343e08d0e): synthetic v1 sessions holding an assistant turn cut off
// mid-stream, written by the canonical v1 pin 92e6c4f4 through FX1's harness (generate-v1.ts), for the
// final-A6 serve walk's `import-qav` group. Kept out of ../v1 so the window suite (both host pins,
// which refuse S14 by design) is unchanged.
//
//   node --import tsx --import ./tests/xdg-isolate.mjs tests/fixtures/v1-import/qav/generate-qav.ts --write|--check
//
// A cut-off turn: the pin's request ran and text streamed, then the process stopped. No step-finish, no
// completion time, no error, no tool part (the census shape: 23 such rows in 642 managed window sessions).
// Its stored time_updated is later than its creation, so a settled completion (= time_updated) is
// distinguishable from creation. That stop is constructed; every other row and the sidecar are the pin's.
// Synthetic; no session data.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
    FORMAT,
    GPT,
    Harness,
    PINS,
    Transcript,
    computeOracle,
    engineFor,
    rebuildMessages,
    releaseClock,
    setClock,
    type FixtureSession,
    type Pin8,
    type V1Fixture,
} from "../generate-v1"
import { releasePinnedV1At } from "../../../instruments/icm3-pinned-v1-at"

const DIR = dirname(fileURLToPath(import.meta.url))
const GENERATOR = "tests/fixtures/v1-import/qav/generate-qav.ts"
const PIN: Pin8 = "92e6c4f4"
const CWD = "/synthetic/project"
const RAW = (label: string) =>
    Array.from({ length: 16 }, (_, i) => `${label} line ${String(i + 1).padStart(2, "0")}: synthetic file content.`).join("\n")

async function work(h: Harness, t: Transcript, text: string, reads: string[] = [], input = 12_000) {
    const id = t.beginAssistant()
    await h.request(id)
    t.text(id, text)
    const calls = reads.map((name) => t.tool(id, "read", { filePath: `${CWD}/src/${name}.ts` }, RAW(name), `src/${name}.ts`))
    t.finish(id, input, reads.length > 0 ? "tool-calls" : "stop")
    return { id, calls }
}
/** A turn the pin requested and streamed text into, then never finished. */
async function cutOff(h: Harness, t: Transcript, text: string, streamedFor = 7_000) {
    const id = t.beginAssistant()
    await h.request(id)
    t.text(id, text)
    const message = t.messages.find((m) => m.id === id)!
    message.time_updated = message.time_created + streamedFor
    assert.equal(message.data.time.completed, undefined)
    assert.equal(message.data.error, undefined)
    assert.ok(!message.parts.some((p) => p.data.type === "tool" || p.data.type === "step-finish"))
    return id
}

interface Built { t: Transcript; sidecar: string; cut: string; notes: string }
const SCENARIOS: { name: string; tag: string; title: string; build(h: Harness, t: Transcript): Promise<Built> }[] = [
    {
        name: "qav-cut",
        tag: "q14",
        title: "Q-AV S14 qav-cut: a cut-off assistant turn mid-history, later rows after it, covered by a v1 compress",
        async build(h, t) {
            t.user([{ text: "Synthetic task: read the settle modules." }])
            const a = await work(h, t, "Reading the first settle module.", ["settle-one"])
            const cut = await cutOff(h, t, "Reading the next settle module, then")
            t.user([{ text: "Continue." }])
            const b = await work(h, t, "settle-one maps rows; reading settle-two.", ["settle-two"], 13_000)
            const c = await work(h, t, "settle-two caches rows.", [], 13_500)
            t.user([{ text: "Fold the settle work so far." }])
            const m = t.beginAssistant()
            await h.request(m)
            h.openPhase()
            await h.manage(m, "compress", { topic: "Settle modules", content: { startId: h.ref(a.id), endId: h.ref(c.id),
                summary: "settle-one maps rows, settle-two caches rows; one turn stopped mid-stream." } })
            t.finish(m, 14_000)
            const e = t.beginAssistant()
            await h.request(e)
            await h.executeIn(e)
            t.finish(e, 13_000)
            h.closePhase()
            t.user([{ text: "Continue after the fold." }])
            await work(h, t, "Continuing after the fold.", [], 10_000)
            const sidecar = await h.save()
            const record = JSON.parse(sidecar).graph.records.find((r: any) => r.kind === "exact-compress")
            assert.ok(record.selectedSourceMessageIds.includes(cut), "the compress selects the cut-off turn")
            assert.ok(record.removableMessageIds.includes(cut), "and removes it")
            return { t, sidecar, cut, notes: `${cut} is cut off between ${a.id} and the user row after it; compress ${a.id}..${c.id} ` +
                `(staged in ${m}, executed in ${e}) selects and removes it; later rows follow` }
        },
    },
    {
        name: "qav-receipt",
        tag: "q15",
        title: "Q-AV S15 qav-receipt: a cut-off assistant turn whose only later row is an ignored-only receipt",
        async build(h, t) {
            t.user([{ text: "Synthetic task: read the receipt-settle modules." }])
            const a = await work(h, t, "Reading the receipt-settle module.", ["rsettle-one"])
            await work(h, t, "rsettle-one parses.", [], 12_500)
            const cut = await cutOff(h, t, "Reading the second receipt-settle module, then")
            // Constructed receipt shape (an ignored-only user message, as S6 builds one): the turn stopped
            // while a producer's receipt was being written. It is the only row after the cut-off turn.
            t.user([{ text: "ICM receipt (synthetic): the queued work was discarded when the turn stopped.", ignored: true }])
            const sidecar = await h.save()
            return { t, sidecar, cut, notes: `${cut} is cut off after ${a.id}; its only later row is an ignored-only receipt; no v1 record` }
        },
    },
    {
        name: "qav-newest",
        tag: "q16",
        title: "Q-AV S16 qav-newest: the newest assistant turn cut off, with no later row",
        async build(h, t) {
            t.user([{ text: "Synthetic task: read the newest-row modules." }])
            await work(h, t, "Reading the newest-row module.", ["newest-one"])
            t.user([{ text: "Continue." }])
            const cut = await cutOff(h, t, "Reading the next newest-row module, then")
            const sidecar = await h.save()
            return { t, sidecar, cut, notes: `${cut} is the newest row and was cut off; no later row; no v1 record` }
        },
    },
]

async function generate() {
    const out = new Map<string, string>()
    try {
        for (const scenario of SCENARIOS) {
            const v1 = await engineFor(PIN)
            const session: FixtureSession = { id: `ses_v1fx_${scenario.tag}`, parentID: null, agent: "build",
                title: `Synthetic v1 import fixture ${scenario.tag}` }
            const t = new Transcript(scenario.tag, session, Number(scenario.tag.replace(/\D/g, "")) * 3_600_000, GPT)
            const h = await Harness.start(v1, t)
            const built = await scenario.build(h, t)
            const rows = built.t.rows()
            setClock(t.now + 600_000)
            const oracle = await computeOracle(v1, session, rebuildMessages(rows), built.sidecar)
            const fixture: V1Fixture & { qav: { cutOff: string } } = {
                format: FORMAT, scenario: scenario.name, pin: PINS[PIN], persistedVersion: JSON.parse(built.sidecar).persistedVersion ?? 0,
                generator: GENERATOR as any, session, rows, sidecar: built.sidecar,
                oracle: { ...oracle, notes: `${scenario.title}. ${built.notes}` }, qav: { cutOff: built.cut },
            }
            out.set(`${scenario.name}.${PIN}.json`, JSON.stringify(fixture, null, 2) + "\n")
        }
    } finally {
        releaseClock()
    }
    return out
}

const mode = process.argv.includes("--write") ? "write" : process.argv.includes("--check") ? "check" : null
assert.ok(mode, "usage: generate-qav.ts --write|--check")
mkdirSync(DIR, { recursive: true })
let failures = 0
for (const [name, text] of await generate()) {
    const path = join(DIR, name)
    if (mode === "write") writeFileSync(path, text, "utf8")
    else if (!existsSync(path) || readFileSync(path, "utf8") !== text) { failures++; console.error(`MISMATCH ${name}`) }
}
console.log(`${mode}: ${failures ? `${failures} failure(s)` : "ok"}`)
releasePinnedV1At()
if (failures) process.exitCode = 1
