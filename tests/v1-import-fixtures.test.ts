// Author: FX1 (Associate-Opus, ses_e4247b5a0ffeA2GKDG79dlYdT2) 2026-11-08T19:14-06:00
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
    test("the expected scenario/pin set is present (S1, S3 and S7 at all three v7 pins)", () => {
        for (const scenario of ["two-applications", "legacy", "state"])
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
