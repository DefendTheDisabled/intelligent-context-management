/**
 * CP-ctx-103 R10, the director's condition 1: for a session that is never handed over, never returned and never
 * parked, preRender, project, floor and prepared behave exactly as they did at ICM 0924f17f (the CP's base): the same
 * Core reads, the same figures, the same withholding, the same commits and the same request contributions.
 *
 * The expectation file was recorded by running THIS test file at 0924f17f (its own fixture and code) on the same C0
 * pin, with ICM_CP103_RECORD naming the output path; see its `provenance`. Record IDs are random, so commits are
 * compared by author, kinds and counts. Hook budgets are the fixture's default (2 s) so that the comparison measures
 * behaviour, not this machine's timing.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync, writeFileSync } from "node:fs"
import { createA3Fixture, hash } from "./host-v2-a3-phaseb-fixture"
import { rowIndexByDefault } from "./instruments/icm3-s14-log"

// The stored-row index changes which Core reads ICM issues, so each full-index mode has its own recording at 0924f17f.
const EXPECTED = rowIndexByDefault()
    ? new URL("./fixtures/icm3-cp103-ordinary-0924f17f-row-index.json", import.meta.url)
    : new URL("./fixtures/icm3-cp103-ordinary-0924f17f.json", import.meta.url)

async function scenario(carrier: "allow" | "refuse") {
    const h = await createA3Fixture({ carrier })
    const steps: unknown[] = []
    try {
        h.config.contextAwareness.overflowProtection.safetyMargin = 8000
        h.config.contextAwareness.overflowProtection.operationalRoom = 12000
        h.window(12000)
        let calls = { ...h.calls }, commits = h.commits.length
        const record = (name: string, step?: Awaited<ReturnType<typeof h.prepare>>, floor?: { floor: { accepted: string } }) => {
            const delta = Object.fromEntries(Object.entries(h.calls).map(([key, value]) => [key, value - (calls as any)[key]]))
            calls = { ...h.calls }
            const written = h.commits.slice(commits).map((commit) => ({ author: commit.author?.kind ?? null,
                kinds: (commit.records ?? []).map((entry: any) => entry.kind).sort(), state: commit.state !== undefined,
                template: commit.template !== undefined }))
            commits = h.commits.length
            const snapshot = h.core.drive.snapshot()
            steps.push({ name, reads: delta, commits: written,
                ...(step ? { figure: step.projection.figure, overTrigger: step.projection.overTrigger,
                    system: step.event.system.length, tail: hash(step.tail), messages: step.request.messages.length } : {}),
                ...(floor ? { floor: floor.floor.accepted } : {}),
                // Everything about a record but its random ID: kind, target, intervals, withheld size, tier, text length.
                records: snapshot.entries.map((entry: any) => JSON.stringify({ kind: entry.record.kind, field: entry.record.field,
                    target: entry.record.target, intervals: entry.record.intervals, anchor: entry.record.anchor,
                    value: typeof entry.record.value === "string" ? entry.record.value.length : undefined,
                    text: typeof entry.record.text === "string" ? entry.record.text.length : undefined,
                    meta: entry.record.meta && { kind: entry.record.meta.kind, tier: entry.record.meta.tier,
                        withheldTokens: entry.record.meta.withheldTokens, blockId: entry.record.meta.blockId },
                    retired: entry.retired ?? null, createdSeq: entry.createdSeq })).sort(),
                revision: snapshot.revision,
                notices: [...h.inbox.keys()].sort(), writes: h.writes.length,
                phase: h.state().contextAwareness.managementPhaseActive, staged: h.state().stagedOps.length })
        }
        record("seed", await h.prepare("msg_ord_seed"))
        await h.stage()
        record("stage")
        const first = await h.prepare("msg_ord_floor")
        record("project", first)
        record("floor", undefined, await h.floor(first))
        record("rerender", await h.prepare("msg_ord_floor"))
        record("retry", await h.prepare("msg_ord_floor", 1))
        record("next", await h.prepare("msg_ord_next"))
        await h.complete("msg_ord_next", 11_500)
        record("after-response", await h.prepare("msg_ord_after"))
        const late = await h.prepare("msg_ord_late")
        record("late-project", late)
        record("late-floor", undefined, await h.floor(late, "late"))
        record("recovery", await h.prepare("msg_ord_recovery"))
        return steps
    } finally { await h.close() }
}

test("CP-103 R10 (condition 1): an ordinary session's preRender, project, floor and prepared are unchanged from 0924f17f", async () => {
    const actual = { allow: await scenario("allow"), refuse: await scenario("refuse") }
    const target = process.env.ICM_CP103_RECORD
    if (target) {
        writeFileSync(target, JSON.stringify({ provenance: process.env.ICM_CP103_PROVENANCE ?? "unspecified", ...actual }, null, 1) + "\n")
        return
    }
    const expected = JSON.parse(readFileSync(EXPECTED, "utf8"))
    assert.deepEqual(actual.allow, expected.allow, "carrier allow")
    assert.deepEqual(actual.refuse, expected.refuse, "carrier refuse")
})
