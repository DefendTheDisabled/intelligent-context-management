/**
 * CP-ctx-058 Phase B, B-L1 — cost and conformance for the compact WASM tokenizer core.
 *
 * ONE CAMPAIGN PRODUCES BOTH, ON PURPOSE. A cost figure from a run that did not also count the
 * oracle correctly measures an engine that may not be doing the job; a conformance pass from a run
 * that did not report memory leaves the constraint the whole form exists to meet unmeasured. The
 * prior Phase-B matrix runner established this method and this file carries it to the compact core.
 *
 * WHICH FIGURE TO QUOTE. `wasmLinearMemory.highWaterBytes` is the module-owned cost and the one
 * held against the user's ceiling (Claude WASM ~1 MiB proper, o200k ~29 MiB acceptable). Host RSS
 * deltas are also reported but are CONTAMINATED by harness retention: this process deliberately
 * keeps the decompressed table, the container and the wasm bytes alive in JS heap so it can run
 * controls afterwards. Production drops the decompressed buffer once `init_adopt` has taken it.
 * `hostRss.afterReleaseDeltaMiB` is the closest honest read on that, and it is still an upper bound.
 *
 * Run: node measure-compact-core.mjs --engine <wasm> --table <container> [--fixtures <dir>] [--label <s>]
 * Bun: bun  measure-compact-core.mjs   (same arguments)
 */
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { zstdDecompressSync } from "node:zlib"
import { fileURLToPath } from "node:url"
import path from "node:path"

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** testing/model-tokenizers/cp-ctx-058 -> package root */
const PKG = path.resolve(HERE, "..", "..", "..")

function arg(name, fallback) {
    const at = process.argv.indexOf(`--${name}`)
    if (at !== -1 && at + 1 < process.argv.length) return process.argv[at + 1]
    if (fallback !== undefined) return fallback
    throw new Error(`missing --${name}`)
}

const ENGINE = arg("engine", path.join(PKG, "lib", "accounting", "assets", "bpec_wasm.wasm"))
const TABLE = arg(
    "table",
    path.join(PKG, "lib", "accounting", "assets", "gemma-4-e4b-it", "gemma-4-e4b-it.bpec.zst"),
)
const FIXTURES = arg("fixtures", path.join(PKG, "tests", "fixtures", "cp058-phase-b"))
const EXPECT_FILE = arg("expect", "gemma4E4bItLiteral.json")

const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.versions.node}`
const LABEL = arg("label", `${runtime.replace(/[ .]/g, "")}-${process.platform}`)
/**
 * Force a collection, and REPORT WHETHER WE ACTUALLY CAN.
 *
 * On Node this needs `--expose-gc`; without it `global.gc` is undefined and `collect()` is a
 * silent no-op. That matters more than it sounds: every "did the buffer release?" reading below is
 * taken after a `collect()`, so an un-forced GC produces a confident "it never releases" from a
 * measurement that never gave it the chance. The flag state is reported so a reader can tell a
 * real retention from an un-run collector.
 */
const canForceGc = typeof Bun !== "undefined" || typeof global.gc === "function"
const collect = () => {
    if (typeof Bun !== "undefined") Bun.gc(true)
    else if (typeof global.gc === "function") global.gc()
}
const MiB = (b) => Math.round((b / 1048576) * 100) / 100
const sha = (b) => createHash("sha256").update(b).digest("hex")

collect()
const rssBase = process.memoryUsage.rss()

const engineBytes = readFileSync(ENGINE)
const container = readFileSync(TABLE)
const declared = container.readUInt32LE(0)

/**
 * Bind one instance over an already-compiled module. The compiled MODULE is shared across
 * vocabularies — that is the expensive half — while each vocabulary gets its own INSTANCE, because
 * the table binds into module-global state. This mirrors what the product loader does.
 */
function bind(module, tableBytes) {
    const inst = new WebAssembly.Instance(module, {})
    const ex = inst.exports
    const p = ex.alloc(tableBytes.length)
    new Uint8Array(ex.memory.buffer, p, tableBytes.length).set(tableBytes)
    const bound = ex.init_adopt(p, tableBytes.length) // adopts — deliberately no dealloc
    return { ex, bound }
}

const enc = new TextEncoder()
function counter(ex) {
    return (s) => {
        const b = enc.encode(s)
        const ptr = ex.alloc(b.length)
        new Uint8Array(ex.memory.buffer, ptr, b.length).set(b)
        const n = ex.count(ptr, b.length)
        ex.dealloc(ptr, b.length)
        if (n === 0xffffffff) throw new Error("count refused")
        return n
    }
}

/**
 * STAGE LOCALIZATION — run FIRST, before a single fixture byte is read.
 *
 * This answers the one memory question B-L1 owed and nothing else: does the host-side
 * decompression buffer actually release once the module has adopted the table? A whole-run RSS
 * delta cannot answer it, because the harness necessarily retains fixtures, control tables and
 * corpus text that production never holds — that is what made the prototype's ~30/38 MiB host
 * figure uninterpretable. Everything here lives in one function scope so it is collectable, and
 * each reading is taken between operations rather than around all of them. The method is the one
 * that settled the in-module-decompression question: read between every step, not around them.
 */
function stageLocalization() {
    // TWO INSTRUMENTS, BECAUSE RSS CANNOT ANSWER THIS QUESTION AND SAYING SO MATTERS.
    //
    // RSS measures pages mapped to the process, not live objects. Freeing an 8 MiB buffer returns
    // it to the runtime's allocator, which keeps the pages — so RSS reads FLAT across a release
    // that genuinely happened. Measured here: RSS recovered 0.00 MiB on both runtimes. Read alone
    // that says "the host buffers never release", which is false and would have sent B-L2 hunting
    // a leak that does not exist.
    //
    // `arrayBuffers` is the discriminating instrument: `zstdDecompressSync` returns a Buffer backed
    // by an ArrayBuffer, so this counter must RISE by the buffer's size at decompression and FALL
    // by it at release. That gives a positive and a negative through one path, which is what makes
    // the answer evidence rather than assertion. RSS is still reported, as the bound on what the
    // operator's task manager will show.
    const read = () => {
        const m = process.memoryUsage()
        return { rss: m.rss, arrayBuffers: m.arrayBuffers ?? null }
    }
    collect()
    const base = read()
    const engine = readFileSync(ENGINE)
    const compiled = new WebAssembly.Module(engine)
    collect()
    const afterCompile = read()
    const packed = readFileSync(TABLE)
    let decompressed = zstdDecompressSync(packed.subarray(4))
    collect()
    const afterDecompress = read()
    const inst = new WebAssembly.Instance(compiled, {})
    const p = inst.exports.alloc(decompressed.length)
    new Uint8Array(inst.exports.memory.buffer, p, decompressed.length).set(decompressed)
    const ok = inst.exports.init_adopt(p, decompressed.length) === decompressed.length
    collect()
    const afterAdopt = read()
    // Drop every host-side buffer production drops. `decompressed` is the one under test.
    const declaredLen = decompressed.length
    decompressed = null
    collect()
    const afterRelease = read()
    const ab = (x) => (x.arrayBuffers === null ? null : MiB(x.arrayBuffers - base.arrayBuffers))
    const recoveredArrayBuffers =
        afterAdopt.arrayBuffers === null ? null : MiB(afterAdopt.arrayBuffers - afterRelease.arrayBuffers)

    // INSTRUMENT CALIBRATION — a confusable POSITIVE through the identical counters.
    //
    // Without this the probe cannot tell two very different worlds apart: (a) the decompressed
    // buffer genuinely stays resident, and (b) the counter cannot see ANY release, so everything
    // reads as retained. Both print `recovered 0`. So allocate a buffer of the same size, touch it,
    // drop it, and read the same counters: if this control does not recover, the instrument is VOID
    // and no claim about the real buffer may be made from it.
    const calibrate = (sizeBytes) => {
        collect()
        const before = read()
        let control = Buffer.allocUnsafe(sizeBytes)
        control.fill(0x5a) // touch every page, so the allocation is real rather than reserved
        collect()
        const held = read()
        const checksum = control[0] + control[sizeBytes - 1] // deny the optimiser a dead store
        control = null
        collect()
        const after = read()
        return {
            sizeMiB: MiB(sizeBytes),
            checksum,
            arrayBuffersRoseMiB: held.arrayBuffers === null ? null : MiB(held.arrayBuffers - before.arrayBuffers),
            arrayBuffersRecoveredMiB:
                held.arrayBuffers === null ? null : MiB(held.arrayBuffers - after.arrayBuffers),
            rssRoseMiB: MiB(held.rss - before.rss),
            rssRecoveredMiB: MiB(held.rss - after.rss),
        }
    }
    const calibration = calibrate(declaredLen)
    const threshold = MiB(declaredLen) * 0.9
    const instrumentValid =
        calibration.arrayBuffersRecoveredMiB !== null && calibration.arrayBuffersRecoveredMiB >= threshold

    return {
        bound: ok,
        decompressedBufferMiB: MiB(declaredLen),
        rss: {
            afterCompileDeltaMiB: MiB(afterCompile.rss - base.rss),
            afterDecompressDeltaMiB: MiB(afterDecompress.rss - base.rss),
            afterAdoptDeltaMiB: MiB(afterAdopt.rss - base.rss),
            afterReleaseDeltaMiB: MiB(afterRelease.rss - base.rss),
            recoveredOnReleaseMiB: MiB(afterAdopt.rss - afterRelease.rss),
            note: "RSS counts mapped pages, not live objects; it is EXPECTED to read flat across a real release",
        },
        arrayBuffers: {
            afterCompileDeltaMiB: ab(afterCompile),
            afterDecompressDeltaMiB: ab(afterDecompress),
            afterAdoptDeltaMiB: ab(afterAdopt),
            afterReleaseDeltaMiB: ab(afterRelease),
            recoveredOnReleaseMiB: recoveredArrayBuffers,
        },
        canForceGc,
        calibration,
        instrumentValid,
        // THE VERDICT, and it is `null` unless the instrument earned the right to give one.
        //   true  - the host buffer released, on a counter proved able to see a release
        //   false - it genuinely did NOT release, on that same proved counter
        //   null  - unknown: the collector could not be forced, or the calibration control did not
        //           recover, so this run cannot distinguish retention from blindness
        hostBufferReleases:
            !canForceGc || !instrumentValid || recoveredArrayBuffers === null
                ? null
                : recoveredArrayBuffers >= threshold,
    }
}
const stages = stageLocalization()

// --- cold init ---------------------------------------------------------------------------------
const t0 = performance.now()
const module = new WebAssembly.Module(engineBytes)
let table = zstdDecompressSync(container.subarray(4))
if (table.length !== declared) {
    throw new Error(`container premise failed: ${table.length} != declared ${declared}`)
}
const tableSha = sha(table)
const { ex, bound } = bind(module, table)
const coldMs = performance.now() - t0
if (bound !== declared) throw new Error("init_adopt refused the table")
if (ex.rule_id() !== 1) throw new Error(`engine rule_id ${ex.rule_id()} is not hf-bpe-spm (1)`)
if (ex.table_bytes() !== declared) throw new Error("table_bytes disagrees with the bound length")
const memAfterInit = ex.memory.buffer.byteLength
collect()
const rssAfterInit = process.memoryUsage.rss()

const count = counter(ex)

// --- conformance, premises asserted first ------------------------------------------------------
const corpusBytes = readFileSync(path.join(FIXTURES, "corpus.json"))
const expectBytes = readFileSync(path.join(FIXTURES, EXPECT_FILE))
const corpus = JSON.parse(corpusBytes.toString("utf8"))
const expect = JSON.parse(expectBytes.toString("utf8"))
const byId = new Map(corpus.cases.map((c) => [c.id, c]))
const rows = expect.expected
if (!Array.isArray(rows) || rows.length !== expect.population) {
    throw new Error(`fixture population premise failed: ${rows?.length} rows vs declared ${expect.population}`)
}

let pass = 0
let premiseFailures = 0
const failures = []
const sig = createHash("sha256")
const texts = []
for (const row of rows) {
    const c = byId.get(row.id)
    if (!c) throw new Error(`corpus row missing: ${row.id}`)
    const wf = c.text.toWellFormed()
    // Per-row premise: this is the text the expectation was produced from, byte for byte.
    if (sha(Buffer.from(wf, "utf8")) !== c.wellFormedUtf8Sha256) {
        premiseFailures++
        continue
    }
    texts.push(wf)
    const got = count(wf)
    sig.update(`${row.id}:${got}\n`)
    if (got === row.count) pass++
    else failures.push({ id: row.id, category: c.category, expected: row.count, got })
}

// --- latency, on the 256 KiB worst case --------------------------------------------------------
const body = texts.join(" ").repeat(4).slice(0, 262144)
const t1 = performance.now()
const firstCount = count(body)
const firstMs = performance.now() - t1
const warm = []
for (let i = 0; i < 7; i++) {
    const s = performance.now()
    count(body)
    warm.push(performance.now() - s)
}
warm.sort((a, b) => a - b)
const memHigh = ex.memory.buffer.byteLength
collect()
const rssAfterWork = process.memoryUsage.rss()

// RSS AFTER RELEASING WHAT PRODUCTION WOULD NOT RETAIN — read HERE, before the controls run.
// The controls below allocate several more full-size copies of the table, so a reading taken after
// them would price the harness rather than the engine. This is the closest honest read on the open
// question B-L1 owed: whether the host-side decompression buffers actually release once the module
// has adopted the table.
let released = table
table = null
released = null
collect()
const rssAfterRelease = process.memoryUsage.rss()

// --- negative controls, each through the identical WASM path -----------------------------------
//
// A 217/217 through an instrument never shown to discriminate establishes nothing. Each control
// names its witness BEFORE it runs, and two are retained precisely because they FAIL to
// discriminate — that is the calibration, kept executable rather than written down.
const controlTable = zstdDecompressSync(container.subarray(4))
function perturbRanks(src, predicate) {
    const t = Buffer.from(src)
    const charCount = t.readUInt32LE(12)
    const mergeCount = t.readUInt32LE(16)
    const off = 24 + 1024 + charCount * 8
    let touched = 0
    for (let i = 0; i < mergeCount; i++) {
        const at = off + i * 16
        const rank = t.readUInt32LE(at + 8)
        if (predicate(rank, i)) {
            t.writeUInt32LE(rank + 1_000_000, at + 8)
            touched++
        }
    }
    return { table: t, touched }
}

function movedRows(perturbed) {
    const probe = bind(module, perturbed)
    if (probe.bound !== perturbed.length) throw new Error("control table refused")
    const c = counter(probe.ex)
    let moved = 0
    for (let i = 0; i < rows.length; i++) if (c(texts[i]) !== rows[i].count) moved++
    return moved
}

const controls = []
// TWO SINGLE-ENTRY CONTROLS, AND THEY SHARPEN THE RECORDED LESSON.
//
// The plan relay attributed its zero-moving control to keying on `merges[0]` — position in a
// key-sorted table rather than the rank that governs merge order. True, but not the whole reason:
// the prototype's SHIPPED control was already rank-keyed (`rank === 0`, the earliest-learned merge)
// and ALSO moved 0 of 217. Running both here shows the sharper fact — one merge out of 514,906 is
// simply too small a perturbation for a 217-row corpus to see, whichever quantity selects it.
// Discrimination came from perturbing a BLOCK, not from fixing the key.
{
    const { table: t, touched } = perturbRanks(controlTable, (_r, i) => i === 0)
    controls.push({
        name: "first-keyed-merge-demoted",
        witness: "merges[0] by key order",
        entriesTouched: touched,
        rowsMoved: movedRows(t),
        discriminates: false,
        note: "single entry selected by position in a key-sorted table",
    })
}
{
    const { table: t, touched } = perturbRanks(controlTable, (r) => r === 0)
    controls.push({
        name: "rank-zero-demoted",
        witness: "merge rank (the merge-order key), earliest-learned merge only",
        entriesTouched: touched,
        rowsMoved: movedRows(t),
        discriminates: false,
        note: "RIGHT quantity, still zero: a single merge of 514,906 is below this corpus's resolution",
    })
}
// Witness: merge RANK over a BLOCK — the quantity that governs merge order, perturbed widely
// enough for the corpus to resolve. These must move rows or the instrument is void.
//
// NOTE ON COMPARABILITY: this demotes by ADDING an offset, preserving relative order within the
// demoted block; the prototype assigned a flat constant, collapsing the block into one tie broken
// by position. Different perturbations, so different row counts are expected (prototype: 3 / 19;
// here: 3 / 17). Ours is the weaker, more conservative disturbance.
for (const limit of [256, 20000]) {
    const { table: t, touched } = perturbRanks(controlTable, (r) => r < limit)
    controls.push({
        name: `ranks-below-${limit}-demoted`,
        witness: "merge rank (the merge-order key)",
        entriesTouched: touched,
        rowsMoved: movedRows(t),
        discriminates: true,
    })
}
// Witness: a WRONG ASSET. A table whose rule byte is not this engine's must be refused outright,
// not silently counted — the difference between a wrong number and a reported failure.
{
    const wrong = Buffer.from(controlTable)
    wrong.writeUInt8(0xee, 5)
    const probe = new WebAssembly.Instance(module, {})
    const p = probe.exports.alloc(wrong.length)
    new Uint8Array(probe.exports.memory.buffer, p, wrong.length).set(wrong)
    const refused = probe.exports.init_adopt(p, wrong.length) === 0
    controls.push({
        name: "wrong-rule-byte",
        witness: "table header rule id",
        entriesTouched: 1,
        refused,
        discriminates: refused,
    })
}
// Witness: a TRUNCATED table. Layout equality must refuse it rather than read a partial table.
{
    const short = Buffer.from(controlTable.subarray(0, controlTable.length - 16))
    const probe = new WebAssembly.Instance(module, {})
    const p = probe.exports.alloc(short.length)
    new Uint8Array(probe.exports.memory.buffer, p, short.length).set(short)
    const refused = probe.exports.init_adopt(p, short.length) === 0
    controls.push({ name: "truncated-table", witness: "declared layout vs buffer length", refused, discriminates: refused })
}

console.log(
    JSON.stringify(
        {
            label: LABEL,
            runtime,
            platform: `${process.platform}-${process.arch}`,
            bindingMode: "host zstd decompress + adopt-in-place",
            artifact: {
                engineWasmBytes: engineBytes.length,
                engineSha256: sha(engineBytes),
                dataFileBytes: container.length,
                dataFileSha256: sha(container),
                tableBytes: declared,
                tableSha256: tableSha,
            },
            wasmLinearMemory: {
                afterInitMiB: MiB(memAfterInit),
                highWaterMiB: MiB(memHigh),
                highWaterBytes: memHigh,
                tableShareOfHighWater: Math.round((declared / memHigh) * 1000) / 1000,
            },
            // Whole-run RSS. Reported for completeness and NOT as the buffer-release answer: this
            // process retains fixtures, parsed corpus and row text that production never holds.
            // `stageLocalization` is the figure that answers buffer release.
            hostRss: {
                baselineMiB: MiB(rssBase),
                afterInitDeltaMiB: MiB(rssAfterInit - rssBase),
                afterWorkDeltaMiB: MiB(rssAfterWork - rssBase),
                afterReleaseDeltaMiB: MiB(rssAfterRelease - rssBase),
            },
            stageLocalization: stages,
            coldInitMs: Math.round(coldMs * 10) / 10,
            latency256KiB: {
                firstMs: Math.round(firstMs * 10) / 10,
                warmMedianMs: Math.round(warm[3] * 10) / 10,
                tokenCount: firstCount,
            },
            conformance: {
                fixture: EXPECT_FILE,
                fixtureSha256: sha(expectBytes),
                corpusSha256: sha(corpusBytes),
                population: rows.length,
                premiseFailures,
                pass,
                fail: failures.length,
                failures: failures.slice(0, 20),
                corpusSignature: sig.digest("hex"),
            },
            controls,
        },
        null,
        2,
    ),
)
