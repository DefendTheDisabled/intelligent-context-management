// Author: FX1 (Associate-Opus, ses_e4247b5a0ffeA2GKDG79dlYdT2) 2026-11-08T20:34-06:00
// M3d T-IMPORT (CP-ctx-074 §8, the T-IMPORT row; 2.15; R-38, R-39, R-42, R34-F1, R35-F2, S-5, I-2):
// the lifetimes imported records keep, and the legacy shapes v1 actually wrote. Every v1 session
// here was written by canonical v1 code (FX1 fixtures, or the CB-3 session built below at pin
// 92e6c4f4), projected by the REAL host importer, extracted and applied through C0's fake.
// "v1 after the same revert" is the pin's own restore over the truncated v1 history.
import assert from "node:assert/strict"
import { after, describe, it } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { encodeIcmV2StateForSession } from "../lib/host/v2/state-commit"
import { loadIcmV2State } from "../lib/host/v2/loaded-state"
import { CarrierMeta, RecordMeta } from "../lib/host/v2/records/meta"
import { mapRows } from "../lib/host/v2/evidence"
import { readRecordHistory } from "../lib/host/v2/records/read"
import { computeStoredSummaryFingerprint } from "../lib/state/fingerprints"
import { candidateIntegrity } from "../lib/state/output-authority-candidate-graph"
import { decodeCandidateV7 } from "../lib/state/output-authority-transaction-candidate"
import { v1RawFromRows } from "../lib/v1-import/raw"
import { PINS, releaseClock } from "./fixtures/v1-import/generate-v1"
import { pinAvailable, releasePinnedV1At } from "./instruments/icm3-pinned-v1-at"
import { v1RowsFrom } from "./v1-import-harness"
import { v1Assistant, v1Text, v1User } from "./v1-import-session"
import {
    accepted,
    aliasOf,
    degradedLegacySession,
    extract,
    fixture,
    host,
    importSource,
    presented,
    project,
    seqOf,
    survivingV1Ids,
    twoExecutesInOneRow,
    v1Presents,
    type DegradedSession,
    type V1Source,
    type V2Rows,
} from "./v1-import-lifetime-helpers"

after(() => {
    releaseClock()
    releasePinnedV1At()
})

const missing = (Object.values(PINS) as string[]).filter((pin) => !pinAvailable(pin))
const skipPinned = missing.length
    ? `canonical pin objects absent (${missing.join(", ")}); the pinned v1 code is read from Git`
    : false

type Fake = ReturnType<typeof createFake>
const records = async (fake: Fake, sessionID: any) =>
    (await fake.domain.view(sessionID, { presented: false, bodies: true })).records
const ids = async (fake: Fake, sessionID: any) =>
    (await records(fake, sessionID)).map((entry) => entry.id).sort()

// Two canonical-v1 sessions built here (the CB-3 legacy session and the two-execute row) and the
// companion session, projected by the host importer once, on first use.
let built:
    | Promise<{
          degraded: DegradedSession
          twoInOne: Awaited<ReturnType<typeof twoExecutesInOneRow>>
          rows: Map<string, V2Rows>
      }>
    | undefined
const sessions = () =>
    (built ??= (async () => {
        const degraded = await degradedLegacySession()
        const twoInOne = await twoExecutesInOneRow()
        return {
            degraded,
            twoInOne,
            rows: project([degraded.source, twoInOne.source, companionSource()]),
        }
    })())

/** ICM's own record reader over the fake's current view: the v1 graph the next action works from. */
async function readBack(fake: Fake, sessionID: any) {
    const view = await fake.domain.view(sessionID, { presented: false, bodies: true })
    const state = decodeIcmV2State(view.state)
    const bodies = await fake.domain.bodies(sessionID, undefined, { presented: false })
    return readRecordHistory(
        view as any,
        mapRows(sessionID, bodies as any, view.rows, state.importedCompanions),
        state.blockLabelHighWater,
    ).graph
}

describe("M3d T-IMPORT: imported lifetimes and legacy shapes", () => {
    // ---------------------------------------------------------------------------------------
    // 1. A revert between two imported applications.
    // Catches: every record authored at the import's anchor (the revert would remove both
    // applications or neither); a regrouping that merges the two applications; a converter
    // whose surviving presentation drifts from v1's (e.g. the induced prune lost with app 2).
    // ---------------------------------------------------------------------------------------
    for (const pin of ["d2d3d133", "54e39f49", "92e6c4f4"] as const)
        it(
            `1. two-applications.${pin}: a revert between the applications removes only the later one, and presents what v1 presents after it`,
            { skip: skipPinned },
            async () => {
                const { source, rows } = fixture(`two-applications.${pin}`)
                const r = await importSource(source, rows)
                accepted(r.report)
                const id = (n: string) => `msg_v1fx_s01_${n}`
                const first = r.batch.groups.find(
                    (group: any) => group.author.messageID === id("0007"),
                )
                const second = r.batch.groups.find(
                    (group: any) => group.author.messageID === id("0011"),
                )
                assert.ok(
                    first && second,
                    "each application is its own group, authored by its execute call",
                )
                assert.equal(r.batch.groups.length, 2)
                assert.deepEqual(
                    await presented(r.fake, r.sessionID),
                    await v1Presents(source),
                    "unreverted import presents v1",
                )

                await r.fake.drive.revert(await seqOf(r.fake, r.sessionID, id("0008")))
                assert.deepEqual(
                    await ids(r.fake, r.sessionID),
                    [...first.records].sort(),
                    "only the later application's records are gone",
                )
                const v1 = await v1Presents(
                    source,
                    await survivingV1Ids(r.fake, r.sessionID, r.packet),
                    aliasOf(r.packet),
                )
                assert.deepEqual(await presented(r.fake, r.sessionID), v1)
                // Non-vacuity: v1 itself presents something different after this revert.
                assert.notDeepEqual(v1, await v1Presents(source))
            },
        )

    // ---------------------------------------------------------------------------------------
    // 2. S-5: a call-authored group. Catches: a group bound to the import anchor (the trailing
    // importer row) instead of its v1 execute row; an author without its call ID (Core's strict
    // "targets before" rule then never applies); a revert that takes more or less than the group.
    // ---------------------------------------------------------------------------------------
    it(
        "2. S-5: a call-authored group is accepted, and a revert past its author row removes exactly that group",
        { skip: skipPinned },
        async () => {
            const { source, rows } = fixture("two-applications.92e6c4f4")
            const r = await importSource(source, rows)
            assert.equal(accepted(r.report).status, "applied")
            const author = "msg_v1fx_s01_0011"
            const group = r.batch.groups.find((item: any) => item.author.messageID === author)
            assert.deepEqual(group.author, { messageID: author, callID: "toolu_001102s01v1fx" })
            const all = await records(r.fake, r.sessionID)
            for (const entry of all.filter((item) => group.records.includes(item.id)))
                assert.equal(
                    entry.authorMessageID,
                    author,
                    `${entry.id} is authored by its v1 execute row`,
                )
            const before = await ids(r.fake, r.sessionID)

            // The import's outer anchor (the importer's trailing row) authors no group.
            const outer = r.batch.author.anchor as string
            assert.notEqual(outer, author)
            await r.fake.drive.revert(await seqOf(r.fake, r.sessionID, outer))
            assert.deepEqual(
                await ids(r.fake, r.sessionID),
                before,
                "reverting the outer anchor alone removes no record",
            )

            await r.fake.drive.revert(await seqOf(r.fake, r.sessionID, author))
            assert.deepEqual(
                await ids(r.fake, r.sessionID),
                before.filter((item) => !group.records.includes(item)),
            )
        },
    )

    // Catches: an import that keeps two same-row applications as one group (Core would bind
    // them to one author identity and readback could never tell them apart).
    it(
        "2. S-5: two applications executed in ONE v1 row import as two call-authored groups",
        { skip: skipPinned },
        async () => {
            const { twoInOne: s, rows } = await sessions()
            const packet = await extract(s.source)
            assert.deepEqual(
                (Object.values((packet.graph as any).outputs.revisions) as any[])
                    .map((stream) => stream.revisions[0].commit.callId)
                    .sort(),
                [s.calls.first, s.calls.second].sort(),
                "premise: v1 wrote two tool-call boundaries on one message",
            )
            const r = await importSource(s.source, rows.get(s.source.name)!, true, packet)
            accepted(r.report)
            const authors = r.batch.groups
                .map((group: any) => group.author)
                .sort((a: any, b: any) => a.callID.localeCompare(b.callID))
            assert.deepEqual(
                authors,
                [s.calls.first, s.calls.second]
                    .sort()
                    .map((callID) => ({ messageID: s.execute, callID })),
            )
        },
    )

    // The in-flight readback fix (meta.executor + import-commit readback): until it lands, every
    // imported call-authored record reads back as its row's request-tail, so two applications in
    // one row become one boundary and S1's records lose their execute call.
    it(
        "2. S-5 readback: ICM's reader recovers each imported group's v1 call boundary",
        {
            skip: skipPinned,
            todo: 'imported records carry no execute call ID (import.ts:184 compiles with author {kind:"operator"}, so compile.ts:160-161 adds no meta.executor); readRecordHistory returns request-tail at the author row for every imported call-authored record',
        },
        async () => {
            const { twoInOne: s, rows } = await sessions()
            const r = await importSource(s.source, rows.get(s.source.name)!)
            accepted(r.report)
            const graph = await readBack(r.fake, r.sessionID)
            for (const [which, target] of Object.entries(s.targets)) {
                const commit = (graph.outputs.revisions[target]?.revisions ?? []).at(-1)
                    ?.commit as any
                assert.deepEqual(
                    [commit?.kind, commit?.messageId, commit?.callId],
                    ["tool-call", s.execute, s.calls[which as "first" | "second"]],
                    `${which} application's boundary`,
                )
            }
            const s1 = fixture("two-applications.92e6c4f4")
            const r1 = await importSource(s1.source, s1.rows)
            const record = (await readBack(r1.fake, r1.sessionID)).records[0] as any
            assert.deepEqual(
                [record.commit.kind, record.commit.callId],
                ["tool-call", "toolu_000702s01v1fx"],
            )
        },
    )

    // ---------------------------------------------------------------------------------------
    // 3. Consumed blocks (R-38). Catches: dropping consumed blocks (nothing to unmask); a
    // consumed block emitted in a separate commit or never superseded (shown at import); a
    // supersede the revert cannot undo; a block removal that outlives its author.
    // ---------------------------------------------------------------------------------------
    it(
        "3. consumed blocks: emitted and superseded in the import commit, masked at import, unmasked when a revert removes the consuming unit",
        { skip: skipPinned },
        async () => {
            const { source, rows } = fixture("consumed.92e6c4f4")
            const r = await importSource(source, rows)
            accepted(r.report)
            const view = await r.fake.domain.view(r.sessionID, { presented: false, bodies: true })
            assert.equal(view.commits.length, 1, "one import commit")
            const carrier = (block: number) =>
                view.records.find(
                    (e) => e.kind === "carrier" && CarrierMeta.parse(e.meta).blockId === block,
                )!
            const [b1, b2, b3] = [carrier(1), carrier(2), carrier(3)]
            const unitOmit = (c: { id: string }) =>
                view.records.find((e) => e.kind === "omit" && e.unit === c.id)!
            const hide = view.records.find((e) => e.record?.kind === "hideCarrier")!
            for (const entry of [b1, b2, b3, unitOmit(b1), hide])
                assert.equal(entry.createdSeq, view.commits[0].revision)
            assert.ok(
                b3.supersedes.includes(b1.id),
                "the consuming carrier supersedes the consumed one in the same commit",
            )
            assert.ok(unitOmit(b3).supersedes.includes(unitOmit(b1).id))
            assert.equal(b1.masked, true)
            assert.equal(unitOmit(b1).masked, true)
            assert.equal((hide.record as any).carrier, b2.id)
            assert.deepEqual(await presented(r.fake, r.sessionID), await v1Presents(source))

            await r.fake.drive.revert(await seqOf(r.fake, r.sessionID, "msg_v1fx_s02_0012"))
            const after = await records(r.fake, r.sessionID)
            const byId = new Map(after.map((e) => [e.id, e]))
            assert.equal(
                byId.has(b3.id) || byId.has(hide.id),
                false,
                "the consuming unit and its removal are gone",
            )
            assert.equal(byId.get(b1.id)?.masked, false, "b1 is unmasked")
            assert.equal(byId.get(unitOmit(b1).id)?.masked, false, "b1's omission is unmasked")
            const v1 = await v1Presents(
                source,
                await survivingV1Ids(r.fake, r.sessionID, r.packet),
                aliasOf(r.packet),
            )
            assert.deepEqual(v1.active, [1, 2])
            assert.deepEqual(await presented(r.fake, r.sessionID), v1)
        },
    )

    // ---------------------------------------------------------------------------------------
    // 4. Legacy units carrier-only (R34-F1, R-42) at distinct anchors (N3), the legacy floor as
    // singleton omits, a non-contiguous floor with kept rows between, and a revert between the
    // anchors. Catches: a range guessed from anchors or the floor (it would hide the kept row);
    // the shared floor assigned to a carrier (its rows would die with that carrier); two units
    // in one group (Core refuses); a unit bound to the import anchor (the revert removes both or
    // neither).
    // ---------------------------------------------------------------------------------------
    const legacyCases: [string, "92e6c4f4" | undefined][] = [
        ["legacy.d2d3d133", undefined],
        ["legacy.54e39f49", undefined],
        ["legacy.92e6c4f4", undefined],
        // The v3 writer's own file: "v1" for it is the canonical loader that migrates it.
        ["legacy-v3-raw.f864e26c", "92e6c4f4"],
    ]
    for (const [name, pin] of legacyCases)
        it(
            `4. ${name}: two v3-migrated legacy units, carrier-only at distinct anchors, floor singletons, revert between the anchors equals v1`,
            { skip: skipPinned },
            async () => {
                const { source, rows } = fixture(name, pin)
                const id = (n: string) => `msg_v1fx_s03_${n}`
                await legacyCase(source, rows, {
                    anchors: [id("0002"), id("0005")],
                    floor: [id("0002"), id("0003"), id("0005"), id("0006")],
                    kept: [id("0004")],
                    cut: id("0005"),
                })
            },
        )

    it(
        "4. canonical CB-3 session (pin 92e6c4f4): two degraded legacy units, carrier-only at distinct anchors; non-contiguous floor; revert between the anchors equals v1",
        { skip: skipPinned },
        async () => {
            const { degraded: d, rows } = await sessions()
            const i = d.ids
            await legacyCase(d.source, rows.get(d.source.name)!, {
                anchors: [i.alpha, i.epsilon],
                floor: [i.alpha, i.mixed, `${i.mixed}_1`, i.notes, i.epsilon, i.notes2],
                v1Floor: [i.alpha, i.mixed, i.notes, i.epsilon, i.notes2],
                kept: [i.pair, i.consolidate, i.stage1, i.execute1, i.next],
                cut: i.epsilon,
            })
        },
    )

    // ---------------------------------------------------------------------------------------
    // 5. I-2. Catches: the floor omitting only the user row (the companion's generated text
    // would stay visible, which v1 never showed); one two-row omit (Core refuses a multi-row
    // carrier-less legacy omit).
    // ---------------------------------------------------------------------------------------
    it(
        "5. I-2: a v1 user message imported as a user row plus its derived synthetic row, inside the floor, yields two single-row omits",
        { skip: skipPinned },
        async () => {
            const { degraded: d, rows } = await sessions()
            const v2 = rows.get(d.source.name)!
            const user = v2.findIndex((row) => row.message.id === d.ids.mixed)
            assert.equal(v2[user].message.type, "user")
            assert.equal(v2[user + 1].message.id, `${d.ids.mixed}_1`)
            assert.equal(
                v2[user + 1].message.type,
                "synthetic",
                "premise: the host importer split the generated text off",
            )
            const r = await importSource(d.source, v2)
            accepted(r.report)
            const companion = v2[user + 1].seq
            assert.deepEqual(
                decodeIcmV2State(
                    (await r.fake.domain.view(r.sessionID, { presented: false })).state,
                ).importedCompanions,
                [companion],
            )
            const all = await records(r.fake, r.sessionID)
            for (const target of [d.ids.mixed, `${d.ids.mixed}_1`]) {
                const omits = all.filter(
                    (e) => e.kind === "omit" && e.targets.includes(target as any),
                )
                assert.equal(omits.length, 1, `${target} has one omit`)
                assert.deepEqual(omits[0].targets, [target], `${target}'s omit is single-row`)
                assert.equal(
                    omits[0].authorMessageID,
                    target,
                    `${target}'s omit is bound to its own row`,
                )
                const group = r.batch.groups.find((g: any) => g.records.includes(omits[0].id))
                assert.deepEqual(group.author, { legacy: "own-row" })
                assert.ok(
                    group.records.every(
                        (rid: string) =>
                            r.batch.records.find((x: any) => x.id === rid).kind !== "carrier",
                    ),
                )
            }
            const v1 = await v1Presents(d.source)
            assert.ok(v1.omitted.includes(d.ids.mixed), "v1 omits the whole message")
            assert.deepEqual(await presented(r.fake, r.sessionID), v1)
        },
    )

    // ---------------------------------------------------------------------------------------
    // 6. Companions. Catches: a proof that accepts any synthetic row after a user row (each
    // near miss below differs from a companion in exactly one condition); a fixed `_1` suffix
    // (the `_2` companion would be missed and its text left unfolded).
    // ---------------------------------------------------------------------------------------
    it("6. companions <id>_1 and, where _1 was taken, <id>_2 are proven by four conditions; near-miss rows are left out", async () => {
        const source = companionSource()
        const v2 =
            (await sessions().catch(() => undefined))?.rows.get(source.name) ??
            project([source]).get(source.name)!
        const id = (n: string) => `msg_v1fx_lt2_${n}`
        const at = (rowID: string) => v2.findIndex((row) => row.message.id === rowID)
        // Premises: the importer wrote each row where this test needs it.
        assert.equal(v2[at(id("0002_1"))].message.type, "synthetic")
        assert.equal(at(id("0002_1")), at(id("0002")) + 1)
        assert.equal(
            v2[at(id("0003_2"))].message.type,
            "synthetic",
            "_1 is taken by a v1 message, so the companion is _2",
        )
        assert.equal(at(id("0003_2")), at(id("0003")) + 1)
        assert.equal(v2[at(id("0003_1"))].message.type, "assistant")
        const nearMiss = {
            labelled: id("0004_1"), // a v1 generated-text-only message: labelled by v1
            afterAssistant: id("0005_1"), // follows an assistant row
            wrongTime: id("0006_1"), // one millisecond later than its user row
            wrongForm: id("0007_0"), // `_0` is not a companion suffix
        }
        for (const [what, rowID] of Object.entries(nearMiss)) {
            assert.equal(
                v2[at(rowID)].message.type,
                "synthetic",
                `premise (${what}): ${rowID} is a synthetic row`,
            )
            assert.equal(
                at(rowID),
                at(rowID.replace(/_\d+$/, "")) + 1,
                `premise (${what}): ${rowID} directly follows its base row`,
            )
        }
        const r = await importSource(source, v2)
        assert.equal(accepted(r.report).summary.companions, 2)
        const view = await r.fake.domain.view(r.sessionID, { presented: false })
        const seq = (rowID: string) => view.rows.find((row) => row.id === rowID)!.seq
        assert.deepEqual(decodeIcmV2State(view.state).importedCompanions, [
            seq(id("0002_1")),
            seq(id("0003_2")),
        ])
        for (const rowID of [id("0002_1"), id("0003_2")])
            assert.equal(
                view.rows.find((row) => row.id === rowID)!.ordinal,
                undefined,
                `${rowID} keeps no label`,
            )
        assert.notEqual(
            view.rows.find((row) => row.id === nearMiss.labelled)!.ordinal,
            undefined,
            "the labelled near miss keeps v1's number",
        )
    })

    // ---------------------------------------------------------------------------------------
    // 7. R35-F2 and R-38. Catches: a converter that salvages the consuming unit alone; a
    // certifier skipped on the import path; an edge compared against the consumer's summary.
    // ---------------------------------------------------------------------------------------
    const tamper = {
        "absent producer": (graph: any) => {
            graph.records = graph.records.filter((record: any) => record.createdBlockId !== 1)
        },
        "mismatched fingerprint": (graph: any) => {
            // The consumer's own summary where the producer's belongs; the record stays self-consistent.
            const consumer = graph.records.find((record: any) => record.createdBlockId === 3)
            consumer.consumedBlocks[0].storedSummaryFingerprint = computeStoredSummaryFingerprint(
                consumer.storedSummary,
            )
            consumer.recordIntegrityFingerprint = candidateIntegrity(consumer)
        },
    }
    const certifierReason = {
        "absent producer": /consumes missing block b1/,
        "mismatched fingerprint": /consumed block b1 summary fingerprint mismatch/,
    }
    for (const [what, mutate] of Object.entries(tamper)) {
        const tampered = () => {
            const { source, rows } = fixture("consumed.92e6c4f4")
            const sidecar = JSON.parse(source.sidecar!)
            mutate(sidecar.graph)
            return { source, rows, sidecar: JSON.stringify(sidecar, null, 2) }
        }
        it(`7. R35-F2 (${what}): v1's certifier rejects the consumed edge; the extractor refuses the session and nothing is emitted`, async () => {
            const { source, rows, sidecar } = tampered()
            // The refusal is v1's certifier's: v1's v7 decode runs it and throws its reason.
            assert.throws(
                () => decodeCandidateV7(Buffer.from(sidecar), v1RawFromRows(source.rows as any)),
                certifierReason[what as keyof typeof certifierReason],
            )
            const packet = await extract(source, sidecar)
            assert.equal(packet.refusal?.code, "sidecar-refused", "refused at extraction")
            assert.equal(packet.graph, null)
            const r = await importSource(source, rows, true, packet)
            assert.equal(r.report.status, "refused")
            assert.equal((r.report as any).code, "sidecar-refused")
            const view = await r.fake.domain.view(r.sessionID, { presented: false })
            assert.equal(r.batches.length, 0, "no batch reached Core, not even a dry run")
            assert.equal(view.commits.length + view.records.length, 0)
            assert.equal(view.owner, undefined, "the session stays unenrolled")
        })
        it(
            `7. R35-F2 (${what}): the refusal states the certifier's reason`,
            {
                todo: "extract.ts:92-99 reports decodeSessionStateBytes' generic \"invalid or unreadable canonical saved state\": persistence.ts:776 replaces the certifier's CompressionGraphError, so the CP's \"with the certifier's reason\" (2.15, R35-F2) is not carried",
            },
            async () => {
                const { source, sidecar } = tampered()
                const packet = await extract(source, sidecar)
                assert.match(
                    packet.refusal?.detail ?? "",
                    certifierReason[what as keyof typeof certifierReason],
                )
            },
        )
    }

    it(
        "7. R-38 positive: predecessor and consumer summaries differ; the edge matches the producer, not the consumer, and survives import and readback",
        { skip: skipPinned },
        async () => {
            const { source, rows } = fixture("consumed.92e6c4f4")
            const graph = JSON.parse(source.sidecar!).graph
            const producer = graph.records.find((record: any) => record.createdBlockId === 1)
            const consumer = graph.records.find((record: any) => record.createdBlockId === 3)
            const edge = consumer.consumedBlocks[0]
            assert.notEqual(producer.storedSummary, consumer.storedSummary)
            assert.equal(
                edge.storedSummaryFingerprint,
                computeStoredSummaryFingerprint(producer.storedSummary),
            )
            assert.notEqual(
                edge.storedSummaryFingerprint,
                computeStoredSummaryFingerprint(consumer.storedSummary),
            )
            const r = await importSource(source, rows)
            accepted(r.report)
            // ICM's own reader rebuilds the edge from the imported records and certifies it again.
            const read = (await readBack(r.fake, r.sessionID)).records as any[]
            const readConsumer = read.find((record) => record.createdBlockId === 3)
            assert.equal(
                readConsumer.consumedBlocks[0].storedSummaryFingerprint,
                edge.storedSummaryFingerprint,
            )
            assert.equal(
                read.find((record) => record.createdBlockId === 1).storedSummary,
                producer.storedSummary,
            )
        },
    )

    // ---------------------------------------------------------------------------------------
    // 8. R-39. The positive goes through the converter; the refusal is Core's verdict on the
    // converter's own batch with the one record moved into the carrier group (a direct
    // ImportCommitInput dry run against the fake). Catches: induced prunes put in the carrier
    // group (Core refuses the whole import); induced prunes authored at the import anchor.
    // ---------------------------------------------------------------------------------------
    it(
        "8. R-39: a compress-induced prune of a legacy compress is accepted in its own carrier-less group and refused inside the carrier group",
        { skip: skipPinned },
        async () => {
            const { degraded: d, rows } = await sessions()
            const v2 = rows.get(d.source.name)!
            const packet = await extract(d.source)
            const induced = (packet.graph as any).outputs.revisions[d.sibling]?.revisions ?? []
            assert.deepEqual(
                induced.map((rev: any) => [rev.source, rev.commit.kind]),
                [["compress-induced", "legacy-unanchored"]],
                "premise: canonical v1 wrote a legacy-coupled induced prune",
            )
            const r = await importSource(d.source, v2, true, packet)
            accepted(r.report)
            const prune = r.batch.records.find(
                (record: any) => record.kind === "replace" && record.target?.callID === d.sibling,
            )
            assert.ok(prune, "the induced prune is emitted")
            const own = r.batch.groups.find((group: any) => group.records.includes(prune.id))
            assert.deepEqual(own.author, { legacy: "own-row" })
            assert.ok(
                own.records.every(
                    (id: string) =>
                        r.batch.records.find((x: any) => x.id === id).kind !== "carrier",
                ),
                "its group has no carrier",
            )
            const entry = (await records(r.fake, r.sessionID)).find((e) => e.id === prune.id)!
            assert.equal(entry.authorMessageID, d.ids.pair, "bound to its own (kept) row")
            const v1 = await v1Presents(d.source)
            assert.equal(
                v1.forms[d.sibling],
                "journal-prune",
                "premise: v1 presents the sibling pruned",
            )
            assert.equal((await presented(r.fake, r.sessionID)).forms[d.sibling], "journal-prune")
            assert.equal(v1.forms[d.keep], undefined, "the preserved output stays raw in v1")

            // The same batch with the prune moved into its legacy unit's carrier group.
            const carrier = r.batch.records.find(
                (record: any) => record.kind === "carrier" && record.anchor === d.ids.alpha,
            )
            const moved = structuredClone(r.batch)
            for (const group of moved.groups)
                group.records = group.records.filter((id: string) => id !== prune.id)
            moved.groups
                .find((group: any) => group.records.includes(carrier.id))
                .records.push(prune.id)
            moved.groups = moved.groups.filter((group: any) => group.records.length)
            const fresh = await host(d.source, v2)
            const base = (await fresh.fake.domain.view(fresh.sessionID, { presented: false }))
                .revision
            const control = await fresh.fake.domain.commit(fresh.sessionID, {
                ...structuredClone(r.batch),
                base,
                dryRun: true,
            } as any)
            assert.equal(
                control.ok,
                true,
                "control: the converter's own batch passes the same dry run",
            )
            const result = await fresh.fake.domain.commit(fresh.sessionID, {
                ...moved,
                base,
                dryRun: true,
            } as any)
            assert.equal(result.ok, false)
            assert.deepEqual(
                (result as any).rejected
                    .filter((item: any) => item.record === prune.id)
                    .map((item: any) => item.code),
                ["after-author"],
            )
        },
    )

    // ---------------------------------------------------------------------------------------
    // 9. The import records v1's processed compaction. Catches: an import whose K-8 omits the
    // processed marker or names another writer: the first cold load would then reset the
    // policy latches v1 had already settled after that compaction.
    // ---------------------------------------------------------------------------------------
    it("9. the first load after import owes no reset for the imported, already-processed compaction", async () => {
        const { source, rows } = fixture("compaction.92e6c4f4")
        const r = await importSource(source, rows)
        accepted(r.report)
        assert.equal(
            r.packet.compaction?.processed,
            true,
            "premise: v1 had processed the compaction",
        )
        const view = await r.fake.domain.view(r.sessionID, { presented: false, boundary: "latest" })
        const marker = view.rows.find((row) => row.type === "compaction")!
        assert.equal(view.population?.boundary, marker.seq)
        const stored = decodeIcmV2State(view.state)
        assert.equal(stored.writerSessionID, r.sessionID)
        assert.equal(stored.compactionProcessedSeq, marker.seq)
        const loaded = await loadIcmV2State(r.fake.domain as any, r.sessionID, view as any)
        assert.equal(loaded.resetOwed, false)
        for (const key of [
            "initControlRecord",
            "initManagementUsedThisEpoch",
            "capacityManagementOccurred",
            "resetNoticeShown",
            "accumulationAnchor",
            "compactionProcessedSeq",
        ] as const)
            assert.deepEqual(loaded.state[key], stored[key], `${key} is not reset`)
        // Control: the same cold load over a K-8 without the processed marker owes the reset.
        const unmarked = encodeIcmV2StateForSession(r.sessionID, {
            ...stored,
            compactionProcessedSeq: null,
        })
        assert.equal(
            (
                await loadIcmV2State(r.fake.domain as any, r.sessionID, {
                    ...view,
                    state: unmarked,
                } as any)
            ).resetOwed,
            true,
        )
    })
})

/** The shared legacy assertions (item 4). `floor` is in v2 rows (companions included). */
async function legacyCase(
    source: V1Source,
    rows: V2Rows,
    expect: { anchors: string[]; floor: string[]; v1Floor?: string[]; kept: string[]; cut: string },
) {
    const packet = await extract(source)
    assert.deepEqual(
        [...(packet.graph as any).legacyCompressedMessageIds].sort(),
        [...(expect.v1Floor ?? expect.floor)].sort(),
        "premise: v1's own floor",
    )
    assert.deepEqual(
        (packet.graph as any).records.map((record: any) => record.kind),
        ["legacy-compress", "legacy-compress"],
        "premise: two v1 legacy units",
    )
    const r = await importSource(source, rows, true, packet)
    accepted(r.report)
    const all = await records(r.fake, r.sessionID)
    const carriers = all.filter((entry) => entry.kind === "carrier")
    assert.equal(carriers.length, 2)
    // Each unit is its carrier alone, at its own stored anchor, in its own group.
    assert.deepEqual(
        carriers.map((entry) => (entry.record as any).anchor).sort(),
        [...expect.anchors].sort(),
    )
    for (const entry of carriers) {
        const meta = CarrierMeta.parse(entry.meta)
        assert.equal(meta.kind, "legacy-compress")
        assert.equal((meta as any).range, undefined, "no per-unit legacy range")
        assert.equal((meta as any).direct, undefined)
        assert.equal(entry.authorMessageID, (entry.record as any).anchor, "bound to its own anchor")
        const group = r.batch.groups.find((item: any) => item.records.includes(entry.id))
        assert.deepEqual(
            group,
            { author: { legacy: "own-row" }, records: [entry.id] },
            "carrier-only group",
        )
        assert.equal(all.filter((other) => other.unit === entry.id).length, 0, "no unit members")
    }
    const outer = r.batch.author.anchor as string
    assert.ok(!expect.anchors.includes(outer), "the import's outer anchor is a third anchor")
    // The floor: one single-row omit per floor row, each bound to its own row; kept rows never omitted.
    const omits = all.filter((entry) => entry.kind === "omit")
    for (const entry of omits) {
        assert.equal(
            RecordMeta.parse(entry.meta).kind,
            "floor",
            "no legacy omit other than the floor",
        )
        assert.equal((entry.record as any).intervals.length, 1)
        assert.equal(
            (entry.record as any).intervals[0].lo,
            (entry.record as any).intervals[0].hi,
            "single-row",
        )
        assert.deepEqual(entry.targets, [entry.authorMessageID])
    }
    assert.deepEqual(omits.flatMap((entry) => entry.targets).sort(), [...expect.floor].sort())
    for (const kept of expect.kept)
        assert.ok(
            !omits.some((entry) => entry.targets.includes(kept as any)),
            `${kept} is not omitted`,
        )
    // Core's contract: each carrier-only group alone passes; two units in one group are refused.
    for (const entry of carriers) {
        const fresh = await host(source, rows)
        const result = await fresh.fake.domain.commit(fresh.sessionID, {
            base: 0,
            author: { kind: "import", anchor: outer },
            records: [entry.record],
            groups: [{ author: { legacy: "own-row" }, records: [entry.id] }],
            dryRun: true,
        } as any)
        assert.equal(result.ok, true, JSON.stringify(result))
    }
    const shared = await host(source, rows)
    const refused = await shared.fake.domain.commit(shared.sessionID, {
        base: 0,
        author: { kind: "import", anchor: outer },
        records: carriers.map((entry) => entry.record),
        groups: [{ author: { legacy: "own-row" }, records: carriers.map((entry) => entry.id) }],
        dryRun: true,
    } as any)
    assert.equal(refused.ok, false)
    assert.ok((refused as any).rejected.every((item: any) => item.code === "schema"))

    // A revert between the anchors removes only the later unit; the result equals v1's.
    const later = carriers.find((entry) => (entry.record as any).anchor === expect.cut)!
    const earlier = carriers.find((entry) => entry !== later)!
    await r.fake.drive.revert(await seqOf(r.fake, r.sessionID, expect.cut))
    const left = await records(r.fake, r.sessionID)
    assert.ok(
        left.some((entry) => entry.id === earlier.id),
        "the earlier unit survives",
    )
    assert.ok(!left.some((entry) => entry.id === later.id), "the later unit is gone")
    const view = await r.fake.domain.view(r.sessionID, { presented: false })
    for (const kept of expect.kept)
        assert.ok(
            view.rows.some((row) => row.id === kept),
            `premise: ${kept} survives the revert`,
        )
    const result = await presented(r.fake, r.sessionID)
    for (const kept of expect.kept) assert.ok(!result.omitted.includes(kept), `${kept} stays shown`)
    const v1 = await v1Presents(
        source,
        await survivingV1Ids(r.fake, r.sessionID, packet),
        aliasOf(packet),
    )
    assert.deepEqual(result, v1)
    assert.deepEqual(v1.active, [CarrierMeta.parse(earlier.meta).blockId])
}

/** v1 rows for item 6: two genuine companions (one at `_2` because a v1 message holds `_1`) and
 *  four near misses, each failing exactly one of the four conditions. No sidecar. */
function companionSource(): V1Source {
    const s = "ses_v1fx_lt2"
    const id = (n: string) => `msg_v1fx_lt2_${n}`
    const mixed = (n: string, at: number) =>
        v1User(s, id(n), at, `request ${n}`, [
            {
                id: `prt_${id(n).slice(4)}_01`,
                type: "text",
                text: `generated context ${n}`,
                synthetic: true,
            },
        ])
    const only = (n: string, at: number, flag: "synthetic" | "ignored") => {
        const message = v1User(s, id(n), at, "")
        message.parts = [
            {
                id: `prt_${id(n).slice(4)}_00`,
                type: "text",
                text: `${flag} text ${n}`,
                [flag]: true,
            } as any,
        ]
        return message
    }
    const raw = [
        v1User(s, id("0000"), 1000, "start"),
        v1Assistant(s, id("0001"), 2000, id("0000"), [v1Text("first answer")]),
        mixed("0002", 3000),
        mixed("0003", 4000),
        v1Assistant(s, id("0003_1"), 5000, id("0003"), [
            v1Text("a v1 message whose ID is the _1 form"),
        ]),
        v1User(s, id("0004"), 6000, "plain request"),
        only("0004_1", 6000, "synthetic"),
        v1Assistant(s, id("0005"), 7000, id("0004"), [v1Text("answer")]),
        only("0005_1", 7000, "ignored"),
        v1User(s, id("0006"), 8000, "plain request"),
        only("0006_1", 8001, "ignored"),
        v1User(s, id("0007"), 9000, "plain request"),
        only("0007_0", 9000, "ignored"),
        v1Assistant(s, id("0008"), 10000, id("0007"), [v1Text("last answer")]),
    ]
    return {
        name: "lt2",
        session: { id: s, parentID: null, agent: "build", title: "Synthetic companion session" },
        rows: v1RowsFrom(raw) as any,
        sidecar: null,
        pin: "92e6c4f4",
    }
}
