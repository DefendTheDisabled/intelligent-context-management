// Author: Assistant-Sonnet 2026-11-08T23:26-06:00
// ICM 3.x M3e, FX2: host-pin selection for the importer instrument (tests/instruments/icm3-m3d-host-import.ts),
// and what the v2 importer's receipt fix (CP-ocp-106, landed as acf-main-v2 2e71d6f82a) changes against the default pin
// (a801b90e10, the control). Every probe projects the same hand-made v1 rows through the REAL importer
// projection at BOTH pins, in isolated Bun children, then reads them back through C0's own gates
// (decodeRow, userOnly). The live suites skip with a stated reason when Bun, the C0 export or either host
// commit is absent. No session data: every ID, time and text is invented.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { after, before, describe, test } from "node:test"
import {
    assistant,
    PROBE_V1,
    scenario,
    text,
    user,
    type Built,
    type Json,
} from "./fixtures/v1-import/probe/generate-probe"
import {
    checkV2,
    ENTRIES,
    FIXTURES,
    gitBlobId,
    HOST_PIN,
    hostTree,
    IMPORTER,
    importerRoot,
    importerSetup,
    projectV1,
    resolveHost,
    ROOT,
    tryResolveHost,
    v2DirName,
    v2Dirs,
    v2PathFor,
    writeV2,
    type Prepared,
    type ProjectionJob,
    type ProjectionResult,
    type V1Fixture,
    type V2File,
} from "./instruments/icm3-m3d-host-import"
import { maintainerHostCommitSkip, requireMaintainerInputs } from "./local-checkouts"

// From the environment (tests/local-checkouts.ts). Unset, the live tests skip and say so.
const BUN = process.env.ICM_HOST_BUN ?? ""
const HOST = process.env.ICM_HOST_REPO ?? ""

/** Core 2e71d6f82a: acf-main-v2 with CP-ocp-106's receipt fix landed (a fast-forward from d449f7bc). Re-pinned from the
 *  task-branch commit 2e71d6f82a: its importer projects all 24 window fixtures byte-identically (only `host` differs). */
const PIN = "2e71d6f82affeae1a5ea04b6169c92b2ed7e533f"
const PIN_SHORT = PIN.slice(0, 8)
/** The acf-main commit whose session/content-filter-fallback.ts defines the part shapes probed below.
 *  Maintainer-only (tests/host-pins.json): public acf-opencode clones lack it, and the test that reads it skips. */
const FILTER_REF = "f92dc8607afbaf2b9d989bb2ad90d77d86de14b1"
const FILTER_SOURCE = "packages/opencode/src/session/content-filter-fallback.ts"
const C0 = join(ROOT, ".c0/packages/core/test/acf/context")
const INSTRUMENT = join(ROOT, "tests/instruments/icm3-m3d-host-import.ts")
const PROBE_V2 = join(FIXTURES, "probe/v2")

const noC0 =
    !existsSync(join(C0, "suite.ts")) &&
    "C0 export absent (npm run c0:export, then git checkout -- c0-pin.json)"
const noBun = !BUN ? "ICM_HOST_BUN is not set" : !existsSync(BUN) && `Bun runtime absent: ${BUN}`
const noPin = (pin: string, label: string) => {
    try {
        return hostTree(pin).size > 0 ? false : `${label} tree is empty in ${HOST}`
    } catch {
        return `${label} (${pin.slice(0, 10)}) is not readable in ${HOST}`
    }
}
const noHosts = !HOST ? "ICM_HOST_REPO is not set" : noPin(HOST_PIN, "default pin") || noPin(PIN, "CP-ocp-106 pin")
const live = noBun || noC0 || noHosts
const noFilterSource = (() => {
    // ICM_REQUIRE_V1_ORACLES=1: run, so a missing maintainer-only commit fails rather than skips.
    if (requireMaintainerInputs()) return false
    if (!HOST) return "ICM_HOST_REPO is not set"
    const absent = maintainerHostCommitSkip(FILTER_REF)
    if (absent) return absent
    try {
        execFileSync("git", ["-C", HOST, "cat-file", "-e", `${FILTER_REF}:${FILTER_SOURCE}`], {
            stdio: "ignore",
        })
        return false
    } catch {
        return `${FILTER_SOURCE} at ${FILTER_REF.slice(0, 10)} is not readable in ${HOST}`
    }
})()

// --- the probe sessions ------------------------------------------------------------------------------------

/** A multi-line report: leading blank line, padded first line, a CRLF inside, a trailing newline, non-ASCII. */
const MULTILINE =
    "\n  ICM \u00b7 management receipt   \nExecuted 2 operations.\r\nRelief ~12.4K tokens.\n"
/** content-filter-fallback.ts replayMarker(): the part a replay with no text part gets; the model never sees it. */
const REPLAY_MARKER: Json = {
    type: "text",
    text: "",
    synthetic: true,
    ignored: true,
    metadata: { content_filter_replay: true },
}
/** content-filter-fallback.ts notice("cyber"): the text of the model-visible fallback record marker() stores. */
const FALLBACK_NOTICE =
    "Anthropic's content filter blocked your last response (category: cyber), so it was discarded. Continue working, using your discretion to stay productive while avoiding further blocks."

const BUILT: Built[] = [
    scenario(
        "pin-receipt",
        { agent: "build", title: "pin probe: ignored-only user messages" },
        [
            user("u1", 1000, [text("Run the tests.")]),
            assistant("a1", 2000, 2500, "u1", [text("Running.")]),
            user("r1", 3000, [text(MULTILINE, { ignored: true })]),
            user("r2", 5000, [
                text("First part\nsecond line", { ignored: true }),
                text("Second part", { ignored: true }),
            ]),
            user("r3", 6000, [text("  \n\t \r\n ", { ignored: true })]),
            user("r4", 7000, [text("", { ignored: true })]),
            user("r5", 8000, [
                text("Part A", {
                    ignored: true,
                    metadata: { kind: "receipt", n: 1, acf: { source: "icm" } },
                }),
                text("Part B", { ignored: true, metadata: { n: 2 } }),
            ]),
            user("r6", 9000, [
                text("Not a namespace", { ignored: true, metadata: { acf: "text" } }),
            ]),
            user("r7", 10000, [text("Array namespace", { ignored: true, metadata: { acf: [1] } })]),
            user("r8", 11000, [
                text("False becomes true", {
                    ignored: true,
                    metadata: { acf: { userOnly: false, keep: 1 } },
                }),
            ]),
        ],
        "Ignored-only user messages: r1 multi-line report; r2 two parts; r3 whitespace only; r4 empty; r5 metadata merge across parts; r6/r7/r8 an acf value that is not a plain object, an array, or carries userOnly:false.",
    ),
    scenario(
        "pin-replay",
        { agent: "build", title: "pin probe: replayed user messages" },
        [
            user("u1", 1000, [text("Please summarize the change."), REPLAY_MARKER]),
            user("u2", 2000, [
                text("Replayed text.", { metadata: { content_filter_replay: true } }),
            ]),
        ],
        "u1: ordinary text plus an empty ignored synthetic replay-marker part; u2: the replayed text part itself carries the replay key. Neither is an ignored-only message.",
    ),
    scenario(
        "pin-replay-only",
        { agent: "build", title: "pin probe: a message that is only a replay marker" },
        [user("u1", 1000, [REPLAY_MARKER])],
        "Boundary: a user message made of the replay marker alone is an ignored-only message like any other.",
    ),
    scenario(
        "pin-notice",
        { agent: "build", title: "pin probe: model-visible content-filter fallback notice" },
        [
            user("u1", 1000, [text("Write the report.")]),
            assistant("a1", 2000, 2500, "u1", [text("Starting")]),
            user("m1", 3000, [
                text(FALLBACK_NOTICE, {
                    synthetic: true,
                    metadata: { content_filter: { action: "retry" } },
                    time: { start: 3000, end: 3000 },
                }),
            ]),
        ],
        "m1: one NON-ignored synthetic text part carrying content-filter metadata (marker() in content-filter-fallback.ts): an ordinary synthetic row, not a receipt.",
    ),
    scenario(
        "pin-receipt-filter",
        { agent: "build", title: "pin probe: receipt carrying recovery metadata" },
        [
            user("u1", 1000, [
                text("Retry note", {
                    ignored: true,
                    metadata: {
                        content_filter_selection: {
                            providerID: "anthropic",
                            modelID: "claude-probe",
                        },
                    },
                }),
            ]),
        ],
        "An ignored-only message whose part carries a recovery key: the recovery record the importer adds after projection must not displace the receipt mark.",
    ),
]
const fixtureOf = (built: Built) => JSON.parse(built.text) as V1Fixture
const FIXTURE_BY_NAME = new Map(BUILT.map((built) => [fixtureOf(built).scenario, fixtureOf(built)]))
const jobOf = (built: Built): ProjectionJob => {
    const fixture = fixtureOf(built)
    return { name: fixture.scenario, session: fixture.session, rows: fixture.rows }
}
const msgId = (slug: string, label: string) => `msg_probe_${slug.replaceAll("-", "")}_${label}`
/** The v1 row's own time_created, so a time check does not restate a literal the fixture could drift from. */
const v1Time = (slug: string, label: string) =>
    FIXTURE_BY_NAME.get(`probe-${slug}`)!.rows.message.find((row) => row.id === msgId(slug, label))!
        .time_created

const probeFiles = (dir: string, suffix: string) =>
    readdirSync(dir)
        .filter((name) => name.endsWith(suffix))
        .sort()

const scratch: string[] = []
const scratchDir = (label: string) => {
    const dir = mkdtempSync(join(tmpdir(), `icm3-m3e-${label}-`))
    scratch.push(dir)
    return dir
}
after(() => {
    for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
})

// --- pin selection (git only: no Bun, no child) ----------------------------------------------------------------

describe("host-pin selection", { skip: noHosts }, () => {
    test("resolveHost reads the host repository only: it resolves commit-ishes to full SHAs and refuses everything else", () => {
        assert.equal(resolveHost(PIN), PIN)
        assert.equal(resolveHost(PIN_SHORT), PIN, "an abbreviation resolves to the full SHA")
        assert.equal(resolveHost(HOST_PIN.slice(0, 10)), HOST_PIN)
        for (const refused of [
            "",
            "definitely-not-a-ref-zzz",
            "--version",
            "-h",
            `${PIN} --all`,
            `${PIN}\n`,
            "0123456789abcdef0123456789abcdef01234567",
        ])
            assert.equal(tryResolveHost(refused), undefined, JSON.stringify(refused))
        assert.throws(() => resolveHost("definitely-not-a-ref-zzz"), /host commit not found/)
    })

    test("each pin has its own asset root and v2 directory, and the default pin keeps its existing names", () => {
        assert.equal(importerRoot(HOST_PIN), IMPORTER)
        assert.equal(importerRoot(HOST_PIN), join(ROOT, ".c0/m3d-importer"))
        assert.equal(importerRoot(PIN), join(ROOT, ".c0", "m3d-importer-2e71d6f82a"))
        assert.equal(v2DirName(HOST_PIN), "v2")
        assert.equal(v2DirName(PIN), "v2-2e71d6f8")
        const v1 = join(FIXTURES, "v1", "x.json")
        assert.equal(v2PathFor(v1), join(FIXTURES, "v2", "x.v2.json"))
        assert.equal(v2PathFor(v1, HOST_PIN), v2PathFor(v1), "the default pin is a801")
        assert.equal(v2PathFor(v1, PIN), join(FIXTURES, "v2-2e71d6f8", "x.v2.json"))
        for (const bad of ["", PIN_SHORT, PIN.toUpperCase(), `${PIN}0`, "../x"]) {
            assert.throws(() => importerRoot(bad), /full 40-hex/, JSON.stringify(bad))
            assert.throws(() => v2DirName(bad), /full 40-hex/, JSON.stringify(bad))
        }
        const root = scratchDir("dirs")
        for (const name of [
            "v2",
            "v2-2e71d6f8",
            "v2-a801b90e",
            "v2-DEADBEEF",
            "v2-2e71d6f",
            "v2-2e71d6f8x",
            "v2x",
            "v3",
            "v1",
            "probe",
        ])
            mkdirSync(join(root, name))
        writeFileSync(join(root, "v2-00000000"), "a file, not a directory")
        assert.deepEqual(
            v2Dirs(root).map((dir) => basename(dir)),
            ["v2", "v2-2e71d6f8", "v2-a801b90e"].sort(),
        )
        assert.deepEqual(v2Dirs(join(root, "missing")), [])
    })

    test(
        "the probe sessions use the content-filter shapes the acf-main producer writes",
        { skip: noFilterSource },
        () => {
            const source = execFileSync(
                "git",
                ["-C", HOST, "show", `${FILTER_REF}:${FILTER_SOURCE}`],
                { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
            )
            assert.match(source, /export const KEY = "content_filter"/)
            assert.match(source, /export const REPLAY_KEY = "content_filter_replay"/)
            const section = (from: string, to: string) =>
                source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)))
            const replay = section("export const replayMarker", "// C-2:")
            for (const piece of [
                'type: "text"',
                'text: ""',
                "synthetic: true",
                "ignored: true",
                "metadata: { [REPLAY_KEY]: true }",
            ])
                assert.ok(replay.includes(piece), `replayMarker() has ${piece}`)
            const marker = section("export function marker(", "const ignored = new Set")
            assert.match(marker, /type: "text",\s+text: notice\(input\.category, input\.sticky\),/)
            assert.match(
                marker,
                /synthetic: true,\s+metadata: \{ \[KEY\]: \{ action: input\.action \} \},/,
            )
            assert.ok(!marker.includes("ignored"), "the fallback notice part is not ignored")
            const template =
                /return `(Anthropic's content filter blocked your last response\$\{named\}[^`]*)`/.exec(
                    source,
                )
            assert.ok(template, "notice() text template")
            assert.equal(
                template[1].replace("${named}", " (category: cyber)").replace("${until}", ""),
                FALLBACK_NOTICE,
            )
        },
    )
})

// --- the real importer at two pins --------------------------------------------------------------------------

describe("importer projection at two host pins", { skip: live }, () => {
    let a801: Prepared
    let cp106: Prepared
    const at = {
        a801: new Map<string, ProjectionResult>(),
        cp106: new Map<string, ProjectionResult>(),
    }
    type Row = Record<string, any>
    let decodeRow: (message: Row) => Row
    let userOnly: (message: Row) => boolean

    const result = (run: Map<string, ProjectionResult>, slug: string) => run.get(`probe-${slug}`)!
    const message = (run: Map<string, ProjectionResult>, slug: string, label: string): Row => {
        const id = msgId(slug, label)
        const found = result(run, slug).rows.filter((row) => row.message.id === id)
        assert.equal(found.length, 1, `${id}: exactly one row`)
        return found[0].message
    }
    /** What a row is after C0's own decode, and whether C0's predicate calls it user-only. */
    const marked = (row: Row) => userOnly(decodeRow(row))

    before(async () => {
        a801 = importerSetup()
        cp106 = importerSetup(PIN)
        const suite = await import("../.c0/packages/core/test/acf/context/suite")
        const context = await import("../.c0/packages/plugin/src/promise/acf-context")
        decodeRow = suite.decodeRow as unknown as typeof decodeRow
        userOnly = context.userOnly as unknown as typeof userOnly
        const jobs = [
            ...BUILT.map(jobOf),
            ...probeFiles(PROBE_V1, ".json").map((name) => {
                const fixture = JSON.parse(readFileSync(join(PROBE_V1, name), "utf8")) as V1Fixture
                return { name: fixture.scenario, session: fixture.session, rows: fixture.rows }
            }),
        ]
        for (const [run, prepared] of [
            [at.a801, a801],
            [at.cp106, cp106],
        ] as const)
            for (const item of projectV1(jobs, prepared)) run.set(item.name, item)
    })

    test("each pin materialized its own importer: separate roots and receipts, and the importer blob git names at the pin", () => {
        assert.equal(a801.pin, HOST_PIN)
        assert.equal(cp106.pin, PIN)
        assert.equal(a801.root, IMPORTER)
        assert.equal(cp106.root, importerRoot(PIN))
        assert.notEqual(a801.root, cp106.root)
        for (const [prepared, blob] of [
            [a801, "36bc42a051835af8f462d34f25b40bcc84dbd931"],
            [cp106, "32986f8c580f47a2656de93a562176528a041f7a"],
        ] as const) {
            assert.equal(prepared.receipt.commit, prepared.pin)
            assert.ok(prepared.source.startsWith(prepared.root))
            assert.equal(
                prepared.receipt.files.find((file) => file.path === ENTRIES[0])?.blob,
                blob,
            )
            assert.equal(
                execFileSync("git", ["-C", HOST, "rev-parse", `${prepared.pin}:${ENTRIES[0]}`], {
                    encoding: "utf8",
                }).trim(),
                blob,
                "the blob git names at the pin",
            )
            assert.equal(
                gitBlobId(readFileSync(join(prepared.source, ENTRIES[0]))),
                blob,
                "the file on disk",
            )
        }
    })

    test("no probe row is silently changed by Core's read decode at either pin", () => {
        for (const run of [at.a801, at.cp106])
            for (const [name, item] of run) assert.deepEqual(item.normalized, [], name)
    })

    test("(a) an ignored-only v1 message is an EMPTY synthetic row at a801 and the receipt itself at 2e71: userOnly, same id and time", () => {
        const id = msgId("pin-receipt", "r1")
        const created = v1Time("pin-receipt", "r1")
        const old = message(at.a801, "pin-receipt", "r1")
        const fixed = message(at.cp106, "pin-receipt", "r1")

        // control: at a801 the message survives only as an empty row with no mark
        assert.deepEqual(old, { id, time: { created }, text: "", type: "synthetic" })
        assert.equal(marked(old), false)

        assert.equal(fixed.id, id)
        assert.equal(fixed.type, "synthetic")
        assert.equal(fixed.text, MULTILINE, "byte-identical text, whitespace and CRLF included")
        assert.equal(
            fixed.description,
            "ICM \u00b7 management receipt",
            "first non-blank line, trimmed",
        )
        assert.deepEqual(fixed.time, { created })
        assert.deepEqual(fixed.time, old.time, "the same time as the empty row")
        assert.deepEqual(fixed.metadata, { acf: { userOnly: true } })
        const decoded = decodeRow(fixed)
        for (const key of ["id", "type", "text", "description"])
            assert.equal(decoded[key], fixed[key], `C0's decode keeps ${key}`)
        assert.deepEqual(decoded.metadata, fixed.metadata)
        assert.equal(userOnly(decoded), true)
        assert.strictEqual(decoded.metadata.acf.userOnly, true, "the literal boolean")

        for (const run of [at.a801, at.cp106])
            for (const label of ["u1", "a1"])
                assert.equal(marked(message(run, "pin-receipt", label)), false, label)
    })

    test("(b) parts join with a blank line; the description is the first non-blank trimmed line, else 'ICM receipt'; part metadata merges and userOnly is set", () => {
        const slug = "pin-receipt"
        const joined = message(at.cp106, slug, "r2")
        assert.equal(joined.text, "First part\nsecond line\n\nSecond part")
        assert.equal(joined.description, "First part")

        const blank = message(at.cp106, slug, "r3")
        assert.equal(blank.text, "  \n\t \r\n ", "an all-blank text is kept as written")
        assert.equal(blank.description, "ICM receipt")
        const empty = message(at.cp106, slug, "r4")
        assert.equal(empty.text, "")
        assert.equal(empty.description, "ICM receipt")

        assert.deepEqual(message(at.cp106, slug, "r5").metadata, {
            kind: "receipt",
            n: 2,
            acf: { source: "icm", userOnly: true },
        })
        assert.equal(message(at.cp106, slug, "r5").text, "Part A\n\nPart B")
        assert.deepEqual(message(at.cp106, slug, "r6").metadata, { acf: { userOnly: true } })
        assert.deepEqual(message(at.cp106, slug, "r7").metadata, { acf: { userOnly: true } })
        assert.deepEqual(message(at.cp106, slug, "r8").metadata, {
            acf: { userOnly: true, keep: 1 },
        })

        for (const label of ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"]) {
            const fixed = message(at.cp106, slug, label)
            assert.equal(marked(fixed), true, `${label}: userOnly at 2e71`)
            assert.strictEqual(decodeRow(fixed).metadata.acf.userOnly, true, label)
            assert.equal(typeof fixed.description, "string", `${label}: has a description`)
            // control: the same v1 message at a801 is empty and unmarked
            const old = message(at.a801, slug, label)
            assert.equal(old.text, "", `${label}: empty at a801`)
            assert.equal("description" in old, false, label)
            assert.equal("metadata" in old, false, label)
            assert.equal(marked(old), false, label)
            assert.deepEqual(old.time, fixed.time, `${label}: same time`)
            assert.equal(old.id, fixed.id)
        }
    })

    test("the importer's own accounting follows: ignored text and dropped metadata of a receipt are no longer 'not projected'", () => {
        const slug = "pin-receipt"
        const parts = FIXTURE_BY_NAME.get(`probe-${slug}`)!.rows.part
        const ignoredParts = parts.filter((part) => JSON.parse(part.data).ignored === true).length
        const metadataParts = parts.filter(
            (part) => JSON.parse(part.data).metadata !== undefined,
        ).length
        const old = result(at.a801, slug).importer.report.counts
        const fixed = result(at.cp106, slug).importer.report.counts
        assert.equal(old["ignored-only-user-converted"], 8)
        assert.equal(fixed["ignored-only-user-converted"], 8)
        assert.equal(old["ignored-text-not-projected"], ignoredParts)
        assert.equal(old["user-part-metadata-not-projected"], metadataParts)
        assert.equal(fixed["ignored-text-not-projected"], undefined)
        assert.equal(fixed["user-part-metadata-not-projected"], undefined)
        assert.equal(
            result(at.a801, slug).importer.report.total -
                result(at.cp106, slug).importer.report.total,
            ignoredParts + metadataParts,
        )
    })

    test("(c) a mixed message (ordinary text + an empty ignored replay marker) is one plain user row at BOTH pins: no companion, no mark", () => {
        const slug = "pin-replay"
        const old = result(at.a801, slug)
        const fixed = result(at.cp106, slug)
        for (const run of [at.a801, at.cp106]) {
            assert.deepEqual(
                result(run, slug).rows.map((row) => row.message.id),
                [msgId(slug, "u1"), msgId(slug, "u2")],
                "two rows for two messages: no <id>_1 companion",
            )
            const mixed = message(run, slug, "u1")
            assert.equal(mixed.type, "user")
            assert.equal(mixed.text, "Please summarize the change.")
            assert.equal(marked(mixed), false)
            assert.equal(mixed.metadata?.acf, undefined, "no acf namespace")
            const replayed = message(run, slug, "u2")
            assert.equal(replayed.type, "user")
            assert.equal(replayed.text, "Replayed text.")
            assert.equal(marked(replayed), false)
            assert.equal(replayed.metadata?.acf, undefined)
        }
        assert.deepEqual(fixed.rows, old.rows, "the receipt fix does not touch these rows")
        assert.deepEqual(fixed.importer, old.importer, "or their accounting")
        assert.equal(
            fixed.importer.report.counts["ignored-text-not-projected"],
            1,
            "the marker is still ignored text that is not projected: it is not a receipt",
        )
        assert.equal(fixed.importer.report.counts["ignored-only-user-converted"], undefined)
    })

    test("(c, boundary) a message that is only a replay marker is an ignored-only message like any other", () => {
        const slug = "pin-replay-only"
        const old = message(at.a801, slug, "u1")
        const fixed = message(at.cp106, slug, "u1")
        assert.equal(old.type, "synthetic")
        assert.equal(old.text, "")
        assert.equal("description" in old, false)
        assert.equal(marked(old), false)
        assert.equal(fixed.type, "synthetic")
        assert.equal(fixed.text, "")
        assert.equal(fixed.description, "ICM receipt", "no text, so the fallback description")
        assert.equal(fixed.metadata.content_filter_replay, true, "the part's own key is kept")
        assert.equal(marked(fixed), true)
    })

    test("(d) a NON-ignored synthetic content-filter notice stays an ordinary, unmarked synthetic row at both pins", () => {
        const slug = "pin-notice"
        const old = result(at.a801, slug)
        const fixed = result(at.cp106, slug)
        assert.deepEqual(fixed.rows, old.rows, "the receipt fix does not touch it")
        assert.deepEqual(fixed.importer, old.importer)
        for (const run of [at.a801, at.cp106]) {
            const row = message(run, slug, "m1")
            assert.equal(row.id, msgId(slug, "m1"))
            assert.equal(row.type, "synthetic")
            assert.equal(row.text, FALLBACK_NOTICE)
            assert.equal("description" in row, false)
            assert.equal(row.metadata?.acf, undefined, "no acf namespace")
            assert.equal(marked(row), false)
            assert.equal(
                result(run, slug).importer.report.counts["ignored-only-user-converted"],
                undefined,
            )
            // its only metadata is the recovery record the importer adds, which keeps the part's action
            const [recovery, ...others] = Object.values(row.metadata)
            assert.equal(others.length, 0)
            assert.equal((recovery as Row).action, "retry")
        }
    })

    test("the recovery record added after projection keeps a receipt's userOnly mark and its saved part metadata", () => {
        const slug = "pin-receipt-filter"
        const old = message(at.a801, slug, "u1")
        const fixed = message(at.cp106, slug, "u1")
        const recoveryKeys = (row: Row) =>
            Object.keys(row.metadata).filter(
                (key) => key !== "acf" && key !== "content_filter_selection",
            )
        assert.equal(recoveryKeys(old).length, 1, "a801: the recovery record is the only metadata")
        assert.deepEqual(Object.keys(old.metadata), recoveryKeys(old))
        assert.equal(old.text, "")
        assert.equal(marked(old), false)
        assert.deepEqual(recoveryKeys(fixed), recoveryKeys(old), "the same recovery record at 2e71")
        assert.equal(fixed.text, "Retry note")
        assert.equal(fixed.description, "Retry note")
        assert.deepEqual(fixed.metadata.content_filter_selection, {
            providerID: "anthropic",
            modelID: "claude-probe",
        })
        assert.equal(marked(fixed), true)
    })

    test("the committed probe's hidden-note message flips from an empty row to a receipt; no other probe row changes", () => {
        const names = probeFiles(PROBE_V1, ".json").map((name) => name.replace(/\.json$/, ""))
        assert.ok(names.includes("probe-user-shapes"))
        for (const name of names) {
            const old = at.a801.get(name)!
            const fixed = at.cp106.get(name)!
            const differing = old.rows.flatMap((row, index) =>
                JSON.stringify(row) === JSON.stringify(fixed.rows[index]) ? [] : [row.message.id],
            )
            assert.equal(old.rows.length, fixed.rows.length, name)
            assert.deepEqual(
                differing,
                name === "probe-user-shapes" ? ["msg_probe_usershapes_u3"] : [],
                name,
            )
        }
        const hidden = message(at.cp106, "user-shapes", "u3")
        assert.equal(hidden.text, "hidden note")
        assert.equal(hidden.description, "hidden note")
        assert.equal(marked(hidden), true)
        assert.equal(marked(message(at.a801, "user-shapes", "u3")), false)
    })

    test("C0 reads the 2e71 receipts like any stored rows: decodeRow, and a createFake bodies() that returns them in seq order", async () => {
        const { SESSION } = await import("../.c0/packages/core/test/acf/context/suite")
        const { createFake } = await import("../.c0/packages/core/test/acf/context/fake")
        const rows = result(at.cp106, "pin-receipt").rows.map((row) => ({
            seq: row.seq,
            message: decodeRow(row.message),
        }))
        const core = createFake(rows as any, { sessionID: SESSION })
        const bodies = await core.domain.bodies(SESSION, undefined, { presented: false })
        assert.deepEqual(
            bodies,
            rows.map((row) => row.message),
        )
        assert.equal(bodies.filter((body: Row) => userOnly(body)).length, 8)
        assert.deepEqual(
            rows.map((row) => row.message.type),
            ["user", "assistant", ...Array(8).fill("synthetic")],
        )
    })

    test("--write --host projects at that pin into v2-<pin8>/ and records its full SHA; --check verifies every file against its own host", () => {
        const first = scratchDir("write")
        const second = scratchDir("write-short")
        for (const root of [first, second]) {
            mkdirSync(join(root, "v1"))
            for (const name of probeFiles(PROBE_V1, ".json"))
                cpSync(join(PROBE_V1, name), join(root, "v1", name))
        }
        const written = writeV2([join(first, "v1")], cp106)
        const dir = join(first, `v2-${PIN_SHORT}`)
        assert.equal(written.length, 9)
        for (const item of written) {
            assert.equal(item.v2, join(dir, basename(item.v2)))
            assert.equal(item.host, PIN)
            assert.equal((JSON.parse(readFileSync(item.v2, "utf8")) as V2File).host, PIN)
        }
        assert.equal(existsSync(join(first, "v2")), false, "nothing is written for the default pin")
        // an abbreviated commit-ish selects the same pin and reproduces the same bytes
        for (const item of writeV2([join(second, "v1")], PIN_SHORT))
            assert.equal(
                readFileSync(item.v2, "utf8"),
                readFileSync(join(dir, basename(item.v2)), "utf8"),
                basename(item.v2),
            )
        // against the committed a801 probe files: only the hidden-note file differs, and only its row u3
        const differing = probeFiles(PROBE_V2, ".v2.json").filter((name) => {
            const committed = JSON.parse(readFileSync(join(PROBE_V2, name), "utf8")) as V2File
            const fresh = JSON.parse(readFileSync(join(dir, name), "utf8")) as V2File
            assert.equal(committed.host, HOST_PIN)
            assert.equal(fresh.host, PIN)
            assert.equal(fresh.sourceSha256, committed.sourceSha256)
            return JSON.stringify({ ...committed, host: PIN }) !== JSON.stringify(fresh)
        })
        assert.deepEqual(differing, ["probe-user-shapes.v2.json"])

        // each file is checked against the host it records; an explicit host is an assertion
        assert.deepEqual(checkV2([dir]), { checked: 9, failures: [] })
        assert.deepEqual(checkV2([dir], PIN), { checked: 9, failures: [] })
        assert.deepEqual(checkV2([dir], cp106), { checked: 9, failures: [] })
        const wrong = checkV2([dir], HOST_PIN)
        assert.equal(wrong.failures.length, 9)
        assert.ok(
            wrong.failures.every((failure) =>
                /written for host 2e71d6f8\w+, not a801b90e\w+/.test(failure),
            ),
            wrong.failures[0],
        )

        // Negative controls with positive twins: the hidden-note file differs between the pins, so the same
        // rows cannot pass under the other pin's host record.
        const hiddenName = "probe-user-shapes.v2.json"
        const fresh = readFileSync(join(dir, hiddenName), "utf8")
        const committed = readFileSync(join(PROBE_V2, hiddenName), "utf8")
        const atPin = join(dir, hiddenName)
        const atA801 = join(first, "v2", hiddenName)
        mkdirSync(join(first, "v2"))
        writeFileSync(atA801, fresh.replace(PIN, HOST_PIN))
        let verdict = checkV2([atA801])
        assert.equal(verdict.failures.length, 1, "2e71's rows under a801's host record")
        assert.match(verdict.failures[0], /not byte-identical/)
        writeFileSync(atA801, committed)
        assert.deepEqual(checkV2([atA801]).failures, [], "positive twin: a801's own file passes")
        writeFileSync(atPin, committed.replace(HOST_PIN, PIN))
        verdict = checkV2([atPin])
        assert.equal(verdict.failures.length, 1, "a801's rows under 2e71's host record")
        assert.match(verdict.failures[0], /not byte-identical/)
        writeFileSync(atPin, fresh)
        assert.deepEqual(checkV2([atPin]).failures, [], "positive twin: 2e71's own file passes")

        // placement: a file belongs where its host and source put it
        writeFileSync(atA801, fresh)
        assert.match(checkV2([atA801]).failures[0], /belongs at .*v2-2e71d6f8/, "2e71 file in v2/")
        writeFileSync(atPin, committed)
        assert.match(
            checkV2([atPin]).failures[0],
            /belongs at .*[\\/]v2[\\/]/,
            "a801 file in v2-2e71d6f8/",
        )
        writeFileSync(atPin, fresh)

        // a recorded host that cannot be used
        writeFileSync(atPin, fresh.replace(PIN, PIN_SHORT))
        verdict = checkV2([atPin])
        assert.equal(verdict.failures.length, 1)
        assert.match(verdict.failures[0], /host must be a full 40-hex commit SHA/)
        writeFileSync(atPin, fresh)
        const absent = "0123456789abcdef0123456789abcdef01234567"
        mkdirSync(join(first, "v2-01234567"))
        const atAbsent = join(first, "v2-01234567", hiddenName)
        writeFileSync(atAbsent, fresh.replace(PIN, absent))
        verdict = checkV2([atAbsent])
        assert.equal(verdict.failures.length, 1)
        assert.match(verdict.failures[0], /is not a commit of/)
        assert.deepEqual(checkV2([dir]).failures, [], "restored files pass again")
    })

    test("the CLI takes --host / --host=<commit> anywhere, defaults --check to the committed v2 directories and refuses a missing or repeated --host", () => {
        const dir = scratchDir("cli")
        mkdirSync(join(dir, "v1"))
        for (const name of probeFiles(PROBE_V1, ".json"))
            cpSync(join(PROBE_V1, name), join(dir, "v1", name))
        writeV2([join(dir, "v1")], cp106)
        const v2 = join(dir, `v2-${PIN_SHORT}`)
        const run = (...args: string[]) =>
            spawnSync(
                process.execPath,
                // The documented CLI line; cwd is the repository root, so --import takes a relative path
                // (an absolute Windows path would have to be a file:// URL).
                ["--import", "tsx", "--import", "./tests/xdg-isolate.mjs", INSTRUMENT, ...args],
                { cwd: ROOT, encoding: "utf8", timeout: 5 * 60 * 1000 },
            )

        let out = run("--check", `--host=${PIN_SHORT}`, v2)
        assert.equal(out.status, 0, out.stderr)
        assert.match(out.stdout, /^9 v2 file\(s\) checked, 0 failure\(s\)/m)
        out = run("--check", v2, "--host", HOST_PIN)
        assert.equal(out.status, 1, "host after the paths, asserting the wrong pin")
        assert.match(out.stderr, /written for host 2e71d6f8\w+, not a801b90e\w+/)
        assert.match(out.stdout, /9 v2 file\(s\) checked, 9 failure\(s\)/)
        out = run("--check", "--host")
        assert.equal(out.status, 2)
        assert.match(out.stderr, /--host needs a commit/)
        out = run("--check", "--host", "--setup")
        assert.equal(out.status, 2)
        out = run("--check", `--host=${PIN_SHORT}`, "--host", HOST_PIN)
        assert.equal(out.status, 2)
        assert.match(out.stderr, /--host given twice/)
        out = run("--bogus")
        assert.equal(out.status, 2)
        assert.match(out.stderr, /usage: --setup/)

        // no paths: every committed v2 directory, or only the one --host selects
        const committed = join(FIXTURES, `v2-${PIN_SHORT}`)
        out = run("--check", "--host", PIN_SHORT)
        assert.equal(out.status, 0, out.stderr)
        if (existsSync(committed))
            assert.ok(
                out.stdout.includes(
                    `${probeFiles(committed, ".v2.json").length} v2 file(s) checked, 0 failure(s)`,
                ),
                out.stdout,
            )
        else assert.match(out.stdout, /^0 v2 file\(s\) checked \(.*does not exist yet\)/m)
    })

    test("every committed v2 directory is current: each file re-projects byte-identically at the host it records", (t) => {
        const dirs = v2Dirs()
        if (dirs.length === 0)
            return t.skip("no committed v2 directory under tests/fixtures/v1-import")
        for (const dir of dirs)
            assert.deepEqual(
                checkV2([dir]),
                { checked: probeFiles(dir, ".v2.json").length, failures: [] },
                dir,
            )
    })
})
