// The converter trial's run folder is the trial's own: only `init` creates it, as a new folder marked at
// once, and `clean` removes only the trial's own outputs. These tests hold the instrument to that, including
// the review's case: a failed `sample` on an existing folder must not leave a marker that a later `clean`
// would trust.
import assert from "node:assert/strict"
import { test } from "node:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { VENUE_MARKER, clean, initVenue, sample } from "./instruments/icm3-converter-trial"

const scratch = () => mkdtempSync(join(tmpdir(), "converter-venue-"))
function withVenue<T>(venue: string, body: () => T): T {
    const prior = process.env.ICM_CONVERTER_TRIAL_VENUE
    process.env.ICM_CONVERTER_TRIAL_VENUE = venue
    try {
        return body()
    } finally {
        if (prior === undefined) delete process.env.ICM_CONVERTER_TRIAL_VENUE
        else process.env.ICM_CONVERTER_TRIAL_VENUE = prior
    }
}
const absentSources = (root: string) => ({
    sourceDb: join(root, "absent.db"),
    sourceStorage: join(root, "absent-storage"),
    sessions: ["ses_absent"],
})

test("a failed sample on an existing folder leaves no marker, and clean then deletes nothing", () => {
    const root = scratch(),
        run = join(root, "venue")
    mkdirSync(join(run, "tmp"), { recursive: true })
    writeFileSync(join(run, "tmp", "unrelated.txt"), "not the trial's")
    withVenue(run, () => {
        assert.throws(() => sample({ run, ...absentSources(root) }), /carries no/)
        assert.equal(existsSync(join(run, VENUE_MARKER)), false, "a failed sample marks nothing")
        assert.throws(() => clean(run, []), /carries no/)
    })
    assert.equal(existsSync(join(run, "tmp", "unrelated.txt")), true)
})

test("init refuses an existing folder, even an empty one, and writes no marker into it", () => {
    const root = scratch(),
        run = join(root, "venue")
    mkdirSync(run)
    withVenue(run, () => assert.throws(() => initVenue(run), /EEXIST/))
    assert.deepEqual(readdirSync(run), [])
})

test("an init-created venue survives a failed sample, and clean removes only the trial's own outputs", () => {
    const root = scratch(),
        run = join(root, "venue")
    withVenue(run, () => {
        initVenue(run)
        assert.equal(existsSync(join(run, VENUE_MARKER)), true)
        assert.throws(() => sample({ run, ...absentSources(root) }), "the absent source database does not open")
        mkdirSync(join(run, "oracle"))
        writeFileSync(join(run, "tier1.json"), "{}\n")
        writeFileSync(join(run, "tier1-1.json"), "{}\n")
        writeFileSync(join(run, "notes.txt"), "not the trial's")
        const result = clean(run, ["tier1.json"])
        assert.deepEqual([...result.removed].sort(), ["copies", "oracle", "tier1-1.json"])
        assert.deepEqual(readdirSync(run).sort(), [VENUE_MARKER, "notes.txt", "tier1.json"].sort())
    })
})

test("every command needs --run to name the folder ICM_CONVERTER_TRIAL_VENUE names", () => {
    const root = scratch(),
        run = join(root, "venue"),
        other = join(root, "other")
    withVenue(run, () => {
        assert.throws(() => initVenue(other), /trial venue/)
        assert.throws(() => clean(other, []), /trial venue/)
        assert.throws(() => sample({ run: other, ...absentSources(root) }), /trial venue/)
    })
    assert.equal(existsSync(other), false)
})
