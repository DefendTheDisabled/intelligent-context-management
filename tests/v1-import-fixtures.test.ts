// Author: FX1 (Associate-Opus, ses_e4247b5a0ffeA2GKDG79dlYdT2) 2026-11-08T19:14-06:00
// Edited by: FX1 (Associate-Opus, ses_e4247b5a0ffeA2GKDG79dlYdT2) 2026-11-08T23:17-06:00 - M3e: S12 receipts, S13 init-open tests
// M3d v1-import fixtures (tests/fixtures/v1-import/v1): every fixture parses, its rows rebuild into
// v1's messages, its sidecar loads and certifies under its OWN pin's loader against those
// messages, the oracle facts reproduce from the committed bytes, and regeneration is
// byte-identical. Parsing needs nothing; the pinned checks need Git (pinned blobs are the code)
// and skip with the reason when the pin's objects are absent.
import assert from "node:assert/strict"
import { after, describe, test } from "node:test"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import {
    FORMAT,
    GENERATOR,
    PINS,
    SCENARIO_NAMES,
    V1_DIR,
    V3_PIN,
    V7_PINS,
    computeOracle,
    computeV3Oracle,
    engineFor,
    fixtureName,
    generate,
    loadUnderPin,
    rebuildMessages,
    releaseClock,
    setClock,
    type Pin8,
    type V1Fixture,
} from "./fixtures/v1-import/generate-v1"
import { pinAvailable, releasePinnedV1At } from "./instruments/icm3-pinned-v1-at"

after(() => {
    releaseClock()
    releasePinnedV1At()
})

const files = readdirSync(V1_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort()
const fixtures = new Map<string, { text: string; fixture: V1Fixture }>(
    files.map((name) => {
        const text = readFileSync(join(V1_DIR, name), "utf8")
        return [name, { text, fixture: JSON.parse(text) as V1Fixture }]
    }),
)
const pin8Of = (fixture: V1Fixture) =>
    (Object.keys(PINS) as Pin8[]).find((key) => PINS[key] === fixture.pin)
const missingPins = (Object.values(PINS) as string[]).filter((pin) => !pinAvailable(pin))
const skipPinned =
    missingPins.length > 0 ? `pinned commits unavailable here: ${missingPins.join(", ")}` : false

describe("v1-import fixtures: files and rows", () => {
    test("the expected scenario/pin set is present (S1, S3, S7, S12 and S13 at all three v7 pins)", () => {
        for (const scenario of ["two-applications", "legacy", "state", "receipts", "init-open"])
            for (const pin8 of V7_PINS)
                assert.ok(fixtures.has(fixtureName(scenario, pin8)), `${scenario} at ${pin8}`)
        assert.ok(fixtures.has(fixtureName("legacy-v3-raw", V3_PIN)))
        for (const scenario of SCENARIO_NAMES)
            assert.ok(
                files.some((name) => name.startsWith(`${scenario}.`)),
                scenario,
            )
    })

    for (const [name, { fixture }] of fixtures)
        test(`${name}: contract fields and v1 storage rows`, () => {
            assert.equal(fixture.format, FORMAT)
            assert.equal(fixture.generator, GENERATOR)
            const pin8 = pin8Of(fixture)
            assert.ok(pin8, "pin is one of the generator's pins")
            assert.equal(name, fixtureName(fixture.scenario, pin8))
            assert.match(fixture.session.id, /^ses_v1fx_s\d\d$/)
            if (fixture.sidecar === null) assert.equal(fixture.persistedVersion, null)
            else
                assert.equal(JSON.parse(fixture.sidecar).persistedVersion, fixture.persistedVersion)
            assert.equal(
                fixture.persistedVersion === 3,
                pin8 === V3_PIN,
                "only S3b carries a pre-v4 sidecar",
            )

            // v1 storage: identities live in columns, never in `data`.
            const messageIDs = new Set<string>()
            for (const row of fixture.rows.message) {
                assert.match(row.id, /^msg_v1fx_s\d\d_\d{4}$/)
                assert.equal(row.session_id, fixture.session.id)
                const data = JSON.parse(row.data)
                for (const key of ["id", "sessionID"])
                    assert.equal(key in data, false, `message data omits ${key}`)
                assert.equal(row.time_created, data.time.created)
                messageIDs.add(row.id)
            }
            for (const row of fixture.rows.part) {
                assert.match(row.id, /^prt_v1fx_s\d\d_\d{4}_\d\d$/)
                assert.ok(messageIDs.has(row.message_id), "no orphan part")
                assert.equal(row.session_id, fixture.session.id)
                const data = JSON.parse(row.data)
                for (const key of ["id", "sessionID", "messageID"])
                    assert.equal(key in data, false, `part data omits ${key}`)
                if (data.type === "tool")
                    assert.ok(
                        ["completed", "error"].includes(data.state.status),
                        "terminal tool state",
                    )
            }

            // v1's reader: (time_created, id) / (message_id, id) order and `{...data, id, ...}`.
            const messages = rebuildMessages(fixture.rows)
            assert.equal(messages.length, fixture.rows.message.length)
            assert.deepEqual(
                messages.map((m) => m.info.id),
                [...fixture.rows.message]
                    .sort((a, b) => a.time_created - b.time_created || (a.id < b.id ? -1 : 1))
                    .map((r) => r.id),
            )
            for (const message of messages) {
                assert.equal(message.info.sessionID, fixture.session.id)
                const ids = message.parts.map((p: any) => p.id)
                // The importer orders parts with localeCompare; synthetic IDs keep that order equal.
                assert.deepEqual(
                    ids,
                    [...ids].sort((a: string, b: string) => a.localeCompare(b)),
                )
                for (const part of message.parts) assert.equal(part.messageID, message.info.id)
            }

            // Oracle shape: refs over the history, block/omission sets from the pin's view.
            for (const id of Object.keys(fixture.oracle.refs))
                assert.ok(messageIDs.has(id), `ref target ${id}`)
            for (const id of fixture.oracle.omittedMessageIds)
                assert.ok(messageIDs.has(id), `omitted ${id}`)
            assert.ok(fixture.oracle.notes.length > 0)
        })
})

// M3e: S12 receipts and S13 init-open, read from the committed bytes.
const userOnlyReceipt = (m: any) =>
    m.info.role === "user" && m.parts.length > 0 && m.parts.every((p: any) => p.ignored === true)

describe("v1-import fixtures: S12 receipts", () => {
    for (const pin8 of V7_PINS)
        test(`receipts.${pin8}: pin-written receipts, inside application 2's range but in none of its sets`, () => {
            const fixture = fixtures.get(fixtureName("receipts", pin8))!.fixture
            const raw = rebuildMessages(fixture.rows)
            const position = new Map(raw.map((m, index) => [m.info.id, index]))
            const receipts = raw.filter(userOnlyReceipt).map((m) => m.info.id)
            // Two per application (stage report, then execute report), each standalone.
            assert.equal(receipts.length, 6)
            const texts = receipts.map((id) => raw[position.get(id)!].parts[0].text as string)
            texts.forEach((text, index) =>
                assert.match(
                    text,
                    index % 2 === 0
                        ? /^\u25a3 ICM \| Queued (prune|compress|extract-distill) \(/
                        : /^Executed management queue \u2014 /,
                ),
            )
            for (const id of receipts) {
                const [part, ...more] = raw[position.get(id)!].parts
                assert.deepEqual(more, [], `${id}: one part`)
                const { type, ignored, synthetic, metadata } = part
                assert.deepEqual(
                    { type, ignored, synthetic, metadata },
                    { type: "text", ignored: true, synthetic: undefined, metadata: undefined },
                )
                // The host's MessageV2.latest makes it the parent of the next assistant message.
                const next = raw[position.get(id)! + 1]
                if (next?.info.role === "assistant") assert.equal(next.info.parentID, id)
            }
            // A receipt (application 3's execute report) is the last stored row.
            assert.equal(fixture.rows.message.at(-1)!.id, receipts[5])

            const record = JSON.parse(fixture.sidecar!).graph.records.find(
                (r: any) => r.kind === "exact-compress",
            )
            const selected: string[] = record.selectedSourceMessageIds
            const [first, last] = [position.get(selected[0])!, position.get(selected.at(-1)!)!]
            const interior = receipts.filter(
                (id) => position.get(id)! > first && position.get(id)! < last,
            )
            assert.deepEqual(interior, receipts.slice(0, 2), "application 1's two receipts")
            // What the pin's own record and view hold for them: nothing. A wrong expectation that
            // receipts are folded members (D/O) would fail here.
            for (const id of interior) {
                for (const key of [
                    "selectedSourceMessageIds",
                    "removableMessageIds",
                    "omittedMessageIds",
                    "retainedMessageIds",
                ])
                    assert.equal(record[key].includes(id), false, `${id} in ${key}`)
                assert.equal(fixture.oracle.omittedMessageIds.includes(id), false, `${id} omitted`)
                assert.ok(fixture.oracle.refs[id], `${id} carries a v1 message number`)
            }
            // The rows around them are folded members.
            for (const id of selected)
                assert.ok(fixture.oracle.omittedMessageIds.includes(id), `${id} folded`)

            // The replayed turn keeps ordinary text and the host's replay marker.
            const mixed = raw.find(
                (m) => m.info.role === "user" && m.parts.length === 2 && !userOnlyReceipt(m),
            )!
            assert.deepEqual(
                mixed.parts.map(({ id, sessionID, messageID, ...data }: any) => data),
                [
                    { type: "text", text: "Continue with the remaining modules." },
                    {
                        type: "text",
                        text: "",
                        synthetic: true,
                        ignored: true,
                        metadata: { content_filter_replay: true },
                    },
                ],
            )
        })
})

describe(
    "v1-import fixtures: S13 init-open (CP-ctx-068 R4) against S7's closed phase",
    { skip: skipPinned },
    () => {
        for (const pin8 of V7_PINS)
            test(`init-open.${pin8}: the pin's restore refunds the latch the lost phase spent`, async () => {
                const v1 = await engineFor(pin8)
                setClock(Date.UTC(2026, 10, 1))
                try {
                    const open = fixtures.get(fixtureName("init-open", pin8))!.fixture
                    const saved = JSON.parse(open.sidecar!).session
                    assert.equal(saved.contextAwareness.managementPhaseActive, true)
                    assert.equal(saved.initManagementUsedThisEpoch, true)
                    assert.equal(saved.initControlRecord.checkpointEpoch, saved.checkpointEpoch)
                    assert.equal(
                        saved.initControlRecord.preCommandInitManagementUsedThisEpoch,
                        false,
                    )
                    const { state } = await loadUnderPin(
                        v1,
                        open.session,
                        rebuildMessages(open.rows),
                        open.sidecar,
                    )
                    assert.equal(state.contextAwareness.managementPhaseActive, false)
                    assert.equal(state.initManagementUsedThisEpoch, false, "latch refunded")
                    assert.equal(state.initControlRecord, null, "record cleared")

                    // Control: S7 saved the same latch and record with its phase closed; R4 must not
                    // fire there, so a restore that refunded unconditionally fails this half.
                    const closed = fixtures.get(fixtureName("state", pin8))!.fixture
                    const control = JSON.parse(closed.sidecar!).session
                    assert.equal(control.contextAwareness.managementPhaseActive, false)
                    assert.equal(control.initManagementUsedThisEpoch, true)
                    const kept = await loadUnderPin(
                        v1,
                        closed.session,
                        rebuildMessages(closed.rows),
                        closed.sidecar,
                    )
                    assert.equal(kept.state.initManagementUsedThisEpoch, true)
                    assert.ok(kept.state.initControlRecord, "record kept")
                } finally {
                    releaseClock()
                }
            })
    },
)

describe(
    "v1-import fixtures: the pin's own loader, numbering and view",
    { skip: skipPinned },
    () => {
        for (const [name, { fixture }] of fixtures)
            test(`${name}: loads, certifies and reproduces its oracle under its pin`, async () => {
                const pin8 = pin8Of(fixture)!
                const v1 = await engineFor(pin8)
                const raw = rebuildMessages(fixture.rows)
                setClock(Date.UTC(2026, 10, 1))
                try {
                    const { notes, ...expected } = fixture.oracle
                    void notes
                    if (pin8 === V3_PIN) {
                        assert.deepEqual(
                            await computeV3Oracle(v1, fixture.session, raw, fixture.sidecar!),
                            expected,
                        )
                        return
                    }
                    if (fixture.sidecar !== null) {
                        // A current v7 file is read in place: the loader neither converts nor rewrites it.
                        const { after } = await loadUnderPin(
                            v1,
                            fixture.session,
                            raw,
                            fixture.sidecar,
                        )
                        assert.equal(
                            after,
                            fixture.sidecar,
                            "v7 load leaves the sidecar bytes unchanged",
                        )
                    }
                    assert.deepEqual(
                        await computeOracle(v1, fixture.session, raw, fixture.sidecar),
                        expected,
                    )
                } finally {
                    releaseClock()
                }
            })

        test("S3b: every v7 pin's loader takes the v3 file on its best-effort path to that pin's S3 view", async () => {
            const v3 = fixtures.get(fixtureName("legacy-v3-raw", V3_PIN))!.fixture
            for (const pin8 of V7_PINS) {
                const s3 = fixtures.get(fixtureName("legacy", pin8))!.fixture
                assert.deepEqual(s3.rows, v3.rows, "S3 and S3b share one transcript")
                const v1 = await engineFor(pin8)
                const raw = rebuildMessages(v3.rows)
                setClock(Date.UTC(2026, 10, 1))
                try {
                    const { after } = await loadUnderPin(v1, v3.session, raw, v3.sidecar)
                    const converted = JSON.parse(after!)
                    assert.equal(
                        converted.persistedVersion,
                        7,
                        "the loader published a v7 conversion",
                    )
                    assert.ok(
                        converted.graph.records.every((r: any) => r.kind === "legacy-compress"),
                    )
                    assert.deepEqual(
                        converted.graph.legacyCompressedMessageIds,
                        s3.oracle.omittedMessageIds,
                    )
                    const { notes, ...expected } = s3.oracle
                    void notes
                    assert.deepEqual(await computeOracle(v1, v3.session, raw, v3.sidecar), expected)
                } finally {
                    releaseClock()
                }
            }
        })

        test("--check: regeneration is byte-identical", async () => {
            const generated = await generate()
            assert.deepEqual([...generated.keys()].sort(), files)
            for (const [name, text] of generated)
                assert.equal(text, fixtures.get(name)!.text, `${name} regenerates byte-identically`)
        })
    },
)
