// Author: Assistant-Sonnet 2026-11-08T19:02-06:00
// Edited by: Assistant-Sonnet 2026-11-08T23:31-06:00 - the committed-files gate covers every v2-<pin8>/ directory
// (host-pin selection, M3e FX2); the pin probes live in tests/v1-import-host-pins.test.ts.
// ICM 3.x M3d, FX2: the host-importer instrument, proven on small hand-made v1 sessions
// (tests/fixtures/v1-import/probe/v1). The committed probe v2 files need no Bun or git to check; the live
// tests run the REAL v1->v2 importer projection (Core a801b90e10) in an isolated Bun child and skip with a
// stated reason when the Bun binary, the C0 export or the pinned host repository is absent.
import assert from "node:assert/strict"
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
import { basename, join } from "node:path"
import { after, before, describe, test } from "node:test"
import { buildAll, PROBE_V1 } from "./fixtures/v1-import/probe/generate-probe"
import {
    checkV2,
    decodeStored,
    ENTRIES,
    FIXTURES,
    HOST_PIN,
    hostTree,
    IMPORTER,
    importerSetup,
    probeTripwires,
    projectV1,
    readV1Fixture,
    ROOT,
    sha,
    v2DirName,
    v2Dirs,
    verifySourceFiles,
    writeV2,
    type Prepared,
    type ProjectionResult,
    type V1Fixture,
    type V2File,
} from "./instruments/icm3-m3d-host-import"

// From the environment (tests/local-checkouts.ts). Unset, the live tests skip and say so.
const BUN = process.env.ICM_HOST_BUN ?? ""
const HOST = process.env.ICM_HOST_REPO ?? ""

const PROBE_V2 = join(FIXTURES, "probe/v2")
const C0 = join(ROOT, ".c0/packages/core/test/acf/context")
const probeFiles = (dir: string, suffix: string) =>
    readdirSync(dir)
        .filter((name) => name.endsWith(suffix))
        .sort()

const noC0 =
    !existsSync(join(C0, "suite.ts")) &&
    "C0 export absent (npm run c0:export, then git checkout -- c0-pin.json)"
const noBun = !BUN ? "ICM_HOST_BUN is not set" : !existsSync(BUN) && `Bun runtime absent: ${BUN}`
const noHost = !HOST ? "ICM_HOST_REPO is not set" : (() => {
    try {
        return hostTree().size > 0 ? false : `pinned host tree is empty: ${HOST} ${HOST_PIN}`
    } catch {
        return `pinned host unavailable: git ls-tree failed for ${HOST} at ${HOST_PIN.slice(0, 10)}`
    }
})()
const live = noBun || noC0 || noHost

test("probe fixtures are exactly what their generator writes", () => {
    const built = buildAll()
    assert.equal(built.length, 9)
    assert.deepEqual(
        probeFiles(PROBE_V1, ".json"),
        built.map((item) => item.name).sort(),
        "no stray or missing probe fixture",
    )
    for (const { name, text } of built)
        assert.equal(readFileSync(join(PROBE_V1, name), "utf8"), text, name)
})

// The real fixture set (v2/ at the default pin, v2-<pin8>/ at any other, written by `--write` over FX1's v1/
// files) gets the same gates once it exists.
const MAIN_V2 = join(FIXTURES, "v2")
const committedV2 = () => [PROBE_V2, ...v2Dirs()].filter((dir) => existsSync(dir))

describe("committed v2 files", { skip: noC0 }, () => {
    test("name their source and host, and load as C0 stored rows through C0's own gates", async () => {
        const { decodeRow, SESSION } = await import("../.c0/packages/core/test/acf/context/suite")
        const { createFake } = await import("../.c0/packages/core/test/acf/context/fake")
        assert.equal(probeFiles(PROBE_V2, ".v2.json").length, 9)
        const files = committedV2().flatMap((dir) =>
            probeFiles(dir, ".v2.json").map((name) => ({ dir, name })),
        )
        for (const { dir, name } of files) {
            const file = JSON.parse(readFileSync(join(dir, name), "utf8")) as V2File
            assert.equal(file.format, "icm.v1-import-v2rows/1")
            assert.match(file.host, /^[0-9a-f]{40}$/, `${dir}/${name}: host is a full SHA`)
            assert.equal(
                basename(dir),
                v2DirName(file.host),
                `${dir}/${name}: sits in the directory its host names`,
            )
            assert.equal(file.source, `v1/${name.replace(/\.v2\.json$/, ".json")}`)
            assert.equal(
                file.sourceSha256,
                sha(readFileSync(join(dir, "..", file.source))),
                `${dir}/${name}`,
            )
            assert.deepEqual(
                file.rows.map((row) => row.seq),
                file.rows.map((_, index) => index),
                `${name}: the importer stores seq 0..n-1`,
            )
            // decodeRow = Schema decode + lossless re-encode: an excess or normalized field would throw here.
            const rows = file.rows.map((row) => ({ seq: row.seq, message: decodeRow(row.message) }))
            const core = createFake(rows, { sessionID: SESSION })
            const bodies = await core.domain.bodies(SESSION, undefined, { presented: false })
            assert.deepEqual(
                bodies,
                rows.map((row) => row.message),
                `${name}: createFake returns the stored rows`,
            )
            const view = await core.domain.view(SESSION, { presented: false })
            assert.deepEqual(
                view.rows.map((row) => row.id),
                rows.map((row) => row.message.id),
                `${name}: the fake's view lists the rows in seq order`,
            )
            assert.ok(
                file.importer.report.version === 1 && Array.isArray(file.importer.warnings),
                name,
            )
        }
    })
})

describe("live importer projection", { skip: live }, () => {
    let prepared: Prepared
    const probes = new Map<string, { fixture: V1Fixture; result: ProjectionResult }>()
    const scratch: string[] = []
    const scratchDir = (label: string) => {
        const base = join(IMPORTER, "runtime", "tmp")
        mkdirSync(base, { recursive: true })
        const dir = mkdtempSync(join(base, `${label}-`))
        scratch.push(dir)
        return dir
    }
    const rows = (scenario: string) =>
        probes.get(`probe-${scenario}`)!.result.rows.map((row) => row.message as any)
    const v1Ids = (scenario: string) =>
        probes
            .get(`probe-${scenario}`)!
            .fixture.rows.message.slice()
            .sort((a, b) => a.time_created - b.time_created || a.id.localeCompare(b.id))
            .map((row) => row.id)

    before(() => {
        prepared = importerSetup()
        const loaded = probeFiles(PROBE_V1, ".json").map(
            (name) => readV1Fixture(join(PROBE_V1, name)).fixture,
        )
        const results = projectV1(
            loaded.map((fixture) => ({
                name: fixture.scenario,
                session: fixture.session,
                rows: fixture.rows,
            })),
            prepared,
        )
        loaded.forEach((fixture, index) =>
            probes.set(fixture.scenario, { fixture, result: results[index] }),
        )
    })
    after(() => {
        for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
    })

    test("the child ran the pinned importer source, and the committed probe v2 files are its output byte for byte", () => {
        assert.equal(prepared.receipt.commit, HOST_PIN)
        const importer = prepared.receipt.files.find((file) => file.path === ENTRIES[0])
        assert.equal(
            importer?.blob,
            "36bc42a051835af8f462d34f25b40bcc84dbd931",
            "the importer blob named by git ls-tree at the pin",
        )
        assert.deepEqual(checkV2([PROBE_V2], prepared), { checked: 9, failures: [] })
        if (existsSync(MAIN_V2))
            assert.deepEqual(checkV2([MAIN_V2], prepared).failures, [], "committed v2/ is current")
    })

    test("no probe row is silently changed by Core's read decode", () => {
        for (const [name, { result }] of probes) assert.deepEqual(result.normalized, [], name)
    })

    test("a plain user/assistant/tool session keeps message IDs and call IDs", () => {
        const messages = rows("plain")
        assert.deepEqual(
            messages.map((message) => message.id),
            v1Ids("plain"),
        )
        assert.deepEqual(
            messages.map((message) => message.type),
            ["user", "assistant", "user", "assistant"],
        )
        const call = messages[1].content.find((item: any) => item.type === "tool")
        assert.equal(call.id, "call_probe_plain_1")
        assert.equal(call.name, "grep")
        assert.equal(call.state.status, "completed")
        assert.deepEqual(call.state.content, [{ type: "text", text: "src/a.ts:1: config" }])
        assert.deepEqual(
            messages[1].content.map((item: any) => item.type),
            ["reasoning", "text", "tool"],
        )
        const projection = probes.get("probe-plain")!
        assert.deepEqual(
            projection.result.rows.map((row) => row.seq),
            [0, 1, 2, 3],
        )
        assert.deepEqual(
            messages.map((message) => message.time.created),
            projection.fixture.rows.message.map((row) => row.time_created),
        )
        assert.ok(
            !messages.some((message) => message.type === "system"),
            "grep is not a renamed tool",
        )
    })

    test("a user message mixing ordinary and synthetic text becomes a user row plus a synthetic <id>_1 row at the next seq", () => {
        const [mixed, companion] = probes.get("probe-user-shapes")!.result.rows
        assert.equal(mixed.message.type, "user")
        assert.equal(mixed.message.id, "msg_probe_usershapes_u1")
        assert.equal((mixed.message as any).text, "Run the tests.")
        assert.equal(companion.seq, mixed.seq + 1)
        assert.equal(companion.message.type, "synthetic")
        assert.equal(companion.message.id, "msg_probe_usershapes_u1_1")
        assert.equal((companion.message as any).text, "Environment: CI mode.")
        assert.deepEqual(
            companion.message.time,
            mixed.message.time,
            "the companion keeps the same time.created",
        )
    })

    test("a synthetic-only user message is one synthetic row under its own ID; an ignored-only one is an empty synthetic row", () => {
        const messages = rows("user-shapes")
        const synthetic = messages.filter((message) => message.id === "msg_probe_usershapes_u2")
        assert.equal(synthetic.length, 1)
        assert.equal(synthetic[0].type, "synthetic")
        assert.equal(synthetic[0].text, "<system-reminder>Mind the budget.</system-reminder>")
        assert.ok(
            !messages.some((message) => message.id === "msg_probe_usershapes_u2_1"),
            "no companion for a standalone row",
        )
        const ignored = messages.filter((message) => message.id === "msg_probe_usershapes_u3")
        assert.equal(ignored.length, 1)
        assert.equal(ignored[0].type, "synthetic")
        assert.equal(ignored[0].text, "")
        assert.equal(
            probes.get("probe-user-shapes")!.result.importer.report.counts[
                "ignored-only-user-converted"
            ],
            1,
        )
        assert.deepEqual(
            messages.map((message) => message.id),
            [
                "msg_probe_usershapes_u1",
                "msg_probe_usershapes_u1_1",
                "msg_probe_usershapes_a1",
                "msg_probe_usershapes_u2",
                "msg_probe_usershapes_a2",
                "msg_probe_usershapes_u3",
                "msg_probe_usershapes_a3",
            ],
        )
    })

    test("a completed compaction pair becomes one compaction row under the user message's ID; unpaired and failed ones project to none", () => {
        const messages = rows("compaction-pair")
        const compactions = messages.filter((message) => message.type === "compaction")
        assert.equal(compactions.length, 1)
        assert.equal(
            compactions[0].id,
            "msg_probe_compactionpair_c1",
            "the user message's ID, not the summary's",
        )
        assert.equal(compactions[0].status, "completed")
        assert.equal(compactions[0].reason, "manual")
        assert.equal(compactions[0].summary, "Earlier: two requests and replies.")
        assert.equal(
            compactions[0].metadata.recent,
            "[User]: Second request.\n\n[Assistant]: Second reply.",
        )
        assert.ok(
            !messages.some((message) => message.id === "msg_probe_compactionpair_s1"),
            "the summary message has no row",
        )
        assert.equal(
            messages.length,
            probes.get("probe-compaction-pair")!.fixture.rows.message.length - 1,
        )
        const neither = probes.get("probe-compaction-incomplete")!.result
        assert.equal(neither.rows.filter((row) => row.message.type === "compaction").length, 0)
        assert.equal(neither.importer.report.counts["incomplete-compaction-not-projected"], 1)
        assert.equal(neither.importer.report.counts["failed-compaction-not-projected"], 1)
        assert.equal(neither.rows.length, 5)
    })

    test("errored and completed tool calls map to terminal tool items with their call IDs", () => {
        const items = rows("tool-states")[1].content
        assert.deepEqual(
            items.map((item: any) => [
                item.id,
                item.name,
                item.state.status,
                item.state.error?.type,
            ]),
            [
                ["call_probe_tools_done", "grep", "completed", undefined],
                ["call_probe_tools_error", "glob", "error", "tool.execution"],
                ["call_probe_tools_interrupted", "list", "error", "tool.interrupted"],
                ["call_probe_tools_running", "grep", "error", "tool.interrupted"],
                ["call_probe_tools_pending", "grep", "error", "tool.interrupted"],
            ],
        )
        for (const item of items)
            assert.ok(["completed", "error"].includes(item.state.status), "terminal state")
        assert.equal(items[1].state.error.message, "no such directory")
        assert.deepEqual(items[0].time, { created: 2100, completed: 2200 })
    })

    test("renamed v1 tools keep their names and append a trailing system notice row; a child's agent comes from its latest user message", () => {
        const messages = rows("renamed-tools")
        assert.deepEqual(
            messages[1].content.map((item: any) => [item.id, item.name]),
            [
                ["call_probe_renamed_1", "read"],
                ["call_probe_renamed_2", "bash"],
            ],
        )
        const notice = messages.at(-1)
        assert.equal(notice.type, "system")
        assert.equal(notice.id, "msg_probe_renamedtools_a1_1")
        assert.match(notice.text, /^The available tools have changed\./)
        assert.match(notice.text, /`bash` tool is now `shell`/)
        assert.match(notice.text, /`read` tool now takes `path` instead of `filePath`/)
        assert.equal(probes.get("probe-child")!.result.importer.session.agent, "explore")
        assert.equal(probes.get("probe-plain")!.result.importer.session.agent, "build")
    })

    test("aborted and provider-errored assistant rows, and an inline file attachment, survive Core's read decode", () => {
        const [aborted, overloaded] = rows("assistant-errors").filter(
            (message) => message.type === "assistant",
        )
        assert.deepEqual(aborted.error, { type: "aborted", message: "Step interrupted" })
        assert.equal(aborted.metadata.v1_abort, "The operation was aborted.")
        assert.deepEqual(overloaded.error, { type: "provider.error", message: "Overloaded" })
        assert.deepEqual(rows("user-file")[0].files, [
            {
                data: "aGVsbG8=",
                mime: "text/plain",
                source: { type: "inline" },
                name: "note.txt",
                mention: { start: 0, end: 9, text: "@note.txt" },
            },
        ])
    })

    test("decode controls: Core's decode flags dropped fields, upgrades legacy shapes and rejects malformed rows", () => {
        const base = { session_id: "ses_control", seq: 0, time_created: 1, time_updated: 1 }
        const [clean, excess, legacy] = decodeStored(
            [
                {
                    name: "clean",
                    rows: [
                        {
                            ...base,
                            id: "msg_control_clean",
                            type: "user",
                            data: { text: "hi", time: { created: 1 } },
                        },
                    ],
                },
                {
                    name: "excess",
                    rows: [
                        {
                            ...base,
                            id: "msg_control_excess",
                            type: "user",
                            data: { text: "hi", time: { created: 1 }, invented: true },
                        },
                    ],
                },
                {
                    name: "legacy",
                    rows: [
                        {
                            ...base,
                            id: "msg_control_legacy",
                            type: "assistant",
                            data: {
                                agent: "build",
                                model: { id: "m", providerID: "p" },
                                content: [{ type: "text", text: "t", state: { sig: 1 } }],
                                providerState: { step: 1 },
                                time: { created: 1 },
                            },
                        },
                    ],
                },
            ],
            prepared,
        )
        assert.deepEqual(clean.normalized, [], "positive control: nothing to flag")
        assert.deepEqual(clean.rows[0].message, {
            id: "msg_control_clean",
            time: { created: 1 },
            text: "hi",
            type: "user",
        })
        assert.deepEqual(
            excess.normalized,
            [{ id: "msg_control_excess", type: "user", differences: [".invented: dropped"] }],
            "negative control confusable with the positive: an invented field is reported, and absent from the row",
        )
        assert.equal("invented" in excess.rows[0].message, false)
        const upgraded = legacy.rows[0].message as any
        assert.deepEqual(
            upgraded.native,
            { step: 1 },
            "providerState is renamed to native by the real read path",
        )
        assert.deepEqual(upgraded.content[0].native, { sig: 1 })
        assert.equal("providerState" in upgraded, false)
        assert.throws(
            () =>
                decodeStored(
                    [
                        {
                            name: "bad",
                            rows: [
                                {
                                    ...base,
                                    id: "msg_control_bad",
                                    type: "user",
                                    data: { text: "no time" },
                                },
                            ],
                        },
                    ],
                    prepared,
                ),
            /Core's row decode rejected msg_control_bad/,
        )
    })

    test("the child's tripwires block a network fetch and process spawns", () => {
        assert.deepEqual(probeTripwires(prepared), {
            fetch: "M3d importer projection attempted fetch",
            "Bun.spawn": "M3d importer projection attempted Bun.spawn",
            "Bun.spawnSync": "M3d importer projection attempted Bun.spawnSync",
        })
    })

    test("source verification accepts the pinned bytes and refuses tampered, missing or mislabelled files", () => {
        const tree = hostTree()
        const files = [...ENTRIES].map((path) => ({ path }))
        const dir = scratchDir("verify")
        for (const { path } of files) {
            mkdirSync(join(dir, path, ".."), { recursive: true })
            cpSync(join(prepared.source, path), join(dir, path))
        }
        verifySourceFiles(dir, files, tree)
        const history = join(dir, ENTRIES[1])
        const original = readFileSync(history)
        writeFileSync(history, Buffer.concat([original, Buffer.from("\n")]))
        assert.throws(() => verifySourceFiles(dir, files, tree), /1 pinned host source problem/)
        writeFileSync(history, original)
        verifySourceFiles(dir, files, tree)
        assert.throws(
            () => verifySourceFiles(dir, [{ path: ENTRIES[0], sha256: "0".repeat(64) }], tree),
            /1 pinned host source problem/,
        )
        rmSync(history)
        assert.throws(() => verifySourceFiles(dir, files, tree), /1 pinned host source problem/)
        assert.throws(
            () => verifySourceFiles(dir, [{ path: "packages/core/src/not-a-host-file.ts" }], tree),
            /pinned host source problem/,
        )
    })

    test("--write is deterministic, and --check refuses a changed row, a changed source and a forged source hash", () => {
        const root = scratchDir("write")
        mkdirSync(join(root, "v1"))
        for (const name of probeFiles(PROBE_V1, ".json"))
            cpSync(join(PROBE_V1, name), join(root, "v1", name))
        const written = writeV2([join(root, "v1")], prepared)
        assert.equal(written.length, 9)
        for (const item of written)
            assert.equal(
                readFileSync(item.v2, "utf8"),
                readFileSync(join(PROBE_V2, basename(item.v2)), "utf8"),
                `${basename(item.v2)}: a second write is byte-identical to the committed file`,
            )
        assert.deepEqual(checkV2([join(root, "v2")], prepared), { checked: 9, failures: [] })

        const v2 = join(root, "v2", "probe-plain.v2.json")
        const v1 = join(root, "v1", "probe-plain.json")
        const good = readFileSync(v2, "utf8")
        const forged = (JSON.parse(good) as V2File).sourceSha256
        writeFileSync(v2, good.replace("Done.", "Done!"))
        let result = checkV2([v2], prepared)
        assert.equal(result.failures.length, 1)
        assert.match(result.failures[0], /not byte-identical/)
        writeFileSync(v2, good.replace(forged, "0".repeat(64)))
        result = checkV2([v2], prepared)
        assert.ok(result.failures.some((failure) => /sourceSha256/.test(failure)))
        writeFileSync(v2, good)
        assert.deepEqual(checkV2([v2], prepared).failures, [], "restored file passes again")
        const source = readFileSync(v1, "utf8")
        writeFileSync(v1, source.replace("Find where", "Find were"))
        result = checkV2([v2], prepared)
        assert.ok(result.failures.some((failure) => /sourceSha256/.test(failure)))
        assert.ok(result.failures.some((failure) => /not byte-identical/.test(failure)))
    })
})
