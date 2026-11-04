// Author: Partner-GPT 2026-11-01T01:05-05:00
// Edited by: Associate-GPT 2026-11-04T15:56-06:00 — independently replay Part 2 handover/return/status contract inputs.
// Contract-only oracle: unmodified pinned C0, never ICM's reader or a historical golden.
import assert from "node:assert/strict"
import { createFake } from "../../.c0/packages/core/test/acf/context/fake"
import {
    decodeRow,
    facts,
    SESSION,
    summarize,
    template,
} from "../../.c0/packages/core/test/acf/context/suite"
import type { CaseSpec, InputRow } from "./icm3-a1-spec"

export type ContractProjection = { rows: any[]; labels: any[]; kept: Record<string, any[]> }

/** The reference consumes the same declared Core INPUTS. Its class is deliberately
 * not v1 parity: agreement cannot validate a supplied/compiled record's policy value. */
export async function contractExpected(
    spec: CaseSpec,
    sourceRows: readonly InputRow[],
    inputSteps: readonly any[],
) {
    assert.equal(spec.oracle, "contract-only")
    const all = new Map(
        sourceRows.map((row) => [
            row.message.id,
            { seq: row.seq, message: decodeRow(row.message) },
        ]),
    )
    const initial = spec.rows.map((row) => {
        const value = all.get(row.message.id)
        assert.ok(value)
        return value
    })
    let session: any = SESSION
    let notices: any[] = []
    const make = async (rows: any[], snapshot?: any, enroll = false) => {
        const value = createFake(rows, { sessionID: session, ...(snapshot ? { snapshot } : {}) })
        await value.domain.register({
            owner: "icm",
            api: 1,
            owns: async () => true,
            labels: spec.emit === false ? { ...template, emit: false } : template,
            hooks: {
                preRender: async (context: any) => {
                    notices.push(context.notices)
                },
                project: async () => ({ figure: 0, overTrigger: false }),
                floor: async () => ({}),
                prepared: async () => {},
                lifecycle: async () => {},
            },
        })
        if (enroll) assert.equal(await value.drive.enroll(facts(0, session)), true)
        return value
    }
    let host = await make(initial, undefined, spec.enroll !== false)
    const steps: any[] = [],
        observations = new Map<number, ContractProjection>()
    for (const original of inputSteps) {
        const step = structuredClone(original)
        const index = steps.length
        if (step.op === "commit") {
            const base =
                step.base ?? (await host.domain.view(session, { presented: false })).revision
            const before = await host.domain.view(session, { presented: false, bodies: true })
            const result = await (step.caller ? host.asOwner(step.caller) : host.domain).commit(
                session,
                { ...step.input, base },
            )
            if (step.expectCodes) {
                assert.equal(result.ok, false, `${spec.name}: contract rejection required`)
                assert.deepEqual(
                    [...new Set((result as any).rejected.map((item: any) => item.code))].sort(),
                    [...step.expectCodes].sort(),
                )
                assert.deepEqual(
                    await host.domain.view(session, { presented: false, bodies: true }),
                    before,
                    "rejection must leave the reference unchanged",
                )
            } else
                assert.equal(
                    result.ok,
                    true,
                    `${spec.name}: C0 rejects supplied/compiled contract input: ${JSON.stringify(result)}`,
                )
        } else if (step.op === "present") {
            const rendered = host.drive.present(
                step.population ? { population: step.population } : {},
                step.boundary,
            )
            const rows = rendered.rows.filter(
                (row) => !step.ids || step.ids.includes(row.message.id),
            )
            const labels = rendered.labels.filter(
                (label) => !step.ids || step.ids.includes(label.messageID),
            )
            step.expect = { rows: rows.map((row) => summarize(row.message)), labels }
            const kept: Record<string, any[]> = {}
            const raw = host.drive.snapshot().rows
            for (const row of rows) {
                const checkpoint: any = row.message
                if (
                    checkpoint.type !== "compaction" ||
                    checkpoint.status !== "completed" ||
                    typeof checkpoint.metadata?.keepID !== "string"
                )
                    continue
                const start = raw.find(
                    (candidate) => candidate.message.id === checkpoint.metadata.keepID,
                )
                if (!start || start.seq >= row.seq) continue
                kept[checkpoint.id] = host.drive
                    .present({ population: { lo: start.seq, hi: row.seq - 1 } })
                    .rows.map((item) => item.message)
            }
            observations.set(index, { rows, labels, kept })
        } else if (step.op === "view") {
            const view = await host.domain.view(session, {
                presented: step.presented ?? false,
                ...(step.boundary === undefined ? {} : { boundary: step.boundary }),
            })
            // This is a presentation/eligibility packet, not an opaque owner-state oracle.
            step.expect = {
                records: view.records.map((record) => ({ id: record.id, masked: record.masked })),
            }
        } else if (step.op === "append") {
            const row = all.get(step.id)
            assert.ok(row, `${spec.name}: unknown contract append ${step.id}`)
            host.drive.append(row)
        } else if (step.op === "revert") await host.drive.revert(step.boundary)
        else if (step.op === "handover") {
            const result = await host.drive.handover(step.input)
            assert.ok(result, `${spec.name}: reference handover must materialize`)
            step.expect = result
        } else if (step.op === "return") {
            step.expect = await host.drive.returned()
            assert.equal(step.expect, true, `${spec.name}: reference return required`)
        } else if (step.op === "status") step.expect = host.drive.status()
        else if (step.op === "restart") host = await make([], host.drive.snapshot())
        else if (step.op === "fork") {
            const forked = host.drive.fork(step.input)
            session = step.input.sessionID
            host = await make([], forked.snapshot)
        } else if (step.op === "preRender") {
            notices = []
            await host.drive.preRender({
                ...facts(0, session),
                ...(step.notices ? { notices: step.notices } : {}),
            })
            assert.ok(notices.length, `${spec.name}: reference preRender policy was not observed`)
            step.expect = notices.at(-1)
        } else if (step.op === "bind") {
            const rows = host.drive
                .snapshot()
                .rows.filter(
                    (row) =>
                        row.message.type !== "assistant" ||
                        row.message.time.completed !== undefined,
                )
            assert.equal(
                step.id,
                rows.at(-1)?.message.id,
                "contract binding is the native settled-row fact",
            )
        } else throw new Error(`${spec.name}: unsupported contract input op ${step.op}`)
        steps.push(step)
    }
    return { steps, observations }
}
