/**
 * CP-ctx-058 Phase B — cost and conformance for the compact WASM tokenizer core.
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
 * ⚠ B-L2 MADE IT MULTI-MODEL AND RULE-AWARE, and the reason is not tidiness. Three claims cannot be
 * made by a per-model run at all: that one compiled module serves two vocabularies, that the two
 * rules dispatch per table, and — the one a stated bound turns on — what TWO MODELS RESIDENT cost
 * together. Running the old shape twice would have produced two files that cannot answer any of them.
 *
 * Run: node measure-compact-core.mjs [--label <s>] [--fixtures <dir>] [--engine <wasm>]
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
const ASSETS = path.join(PKG, "lib", "accounting", "assets")

function arg(name, fallback) {
    const at = process.argv.indexOf(`--${name}`)
    if (at !== -1 && at + 1 < process.argv.length) return process.argv[at + 1]
    if (fallback !== undefined) return fallback
    throw new Error(`missing --${name}`)
}

const ENGINE = arg("engine", path.join(ASSETS, "bpec_wasm.wasm"))
const FIXTURES = arg("fixtures", path.join(PKG, "tests", "fixtures", "cp058-phase-b"))

/**
 * The roster, in landing order. `rule` is the number whose bit `rule_mask()` must set, and it is
 * asserted against the table header rather than trusted — a model row that disagreed with the bytes
 * it points at would otherwise measure the wrong thing under a confident label.
 */
const MODELS = [
    {
        name: "gemma-4-e4b-it",
        rule: 1,
        table: path.join(ASSETS, "gemma-4-e4b-it", "gemma-4-e4b-it.bpec.zst"),
        expect: "gemma4E4bItLiteral.json",
        note: "B-L1. REGRESSION CONTROL for B-L2: its corpus signature must not move.",
    },
    {
        name: "deepseek-v4-pro",
        rule: 2,
        table: path.join(ASSETS, "deepseek-v4-pro", "deepseek-v4-pro.bpec.zst"),
        expect: "deepseekV4ProLiteral.json",
        note: "B-L2. The regex split chain and ByteLevel initialisation.",
    },
    {
        name: "glm-5-3",
        rule: 2,
        table: path.join(ASSETS, "glm-5-3", "glm-5-3.bpec.zst"),
        expect: "glm53Literal.json",
        note: "B-L3. Rule 2 again, plus `ignore_merges` and the only pattern needing `unicode-case`.",
    },
    {
        name: "kimi-k3",
        rule: 3,
        table: path.join(ASSETS, "kimi-k3", "kimi-k3.bpec.zst"),
        expect: "kimiK3Literal.json",
        note:
            "B-L4. The tiktoken rule - a different merge, not a variant. Its table carries the WHOLE " +
            "vocabulary, so it is the largest table per byte of vocabulary; and its `maxRun` cap bounds " +
            "the largest pre-token, so unlike rule 1 its workspace cannot grow with the body.",
    },
]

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
/**
 * ONE COMPILED MODULE FOR EVERY VOCABULARY — the expensive half, shared. Each vocabulary gets its
 * own INSTANCE, because the table binds into module-global state. This mirrors the product loader,
 * and B-L2 is the first run that can show it: with one model, sharing and per-model compilation are
 * indistinguishable.
 */
const module = new WebAssembly.Module(engineBytes)

function bind(tableBytes) {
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

/** Header reads, shared by the harness and its controls so neither can drift from the layout. */
const header = (t) => ({
    magic: t.subarray(0, 4).toString("ascii"),
    version: t.readUInt8(4),
    rule: t.readUInt8(5),
    flags: t.readUInt8(6),
    charCount: t.readUInt32LE(12),
    mergeCount: t.readUInt32LE(16),
    preBytes: t.readUInt32LE(20),
})
/**
 * Where the merge array starts. ⚠ B-L2 INSERTED `preBytes` BETWEEN the header and the characters,
 * so the B-L1 form of this arithmetic (`24 + 1024 + charCount * 8`) now lands inside the
 * pre-tokenizer program for any rule-2 table. It stayed correct for Gemma by accident — `preBytes`
 * is 0 there — which is exactly the kind of silent, model-dependent wrongness a control must not have.
 */
const mergesOffset = (h) => 24 + 1024 + h.preBytes + h.charCount * 8

/**
 * STAGE LOCALIZATION — run FIRST, before a single fixture byte is read.
 *
 * This answers the one memory question B-L1 owed and nothing else: does the host-side
 * decompression buffer actually release once the module has adopted the table? A whole-run RSS
 * delta cannot answer it, because the harness necessarily retains fixtures, control tables and
 * corpus text that production never holds. Everything here lives in one function scope so it is
 * collectable, and each reading is taken between operations rather than around all of them.
 */
function stageLocalization(tablePath) {
    // TWO INSTRUMENTS, BECAUSE RSS CANNOT ANSWER THIS QUESTION AND SAYING SO MATTERS.
    //
    // RSS measures pages mapped to the process, not live objects. Freeing an 8 MiB buffer returns
    // it to the runtime's allocator, which keeps the pages — so RSS reads FLAT across a release
    // that genuinely happened. `arrayBuffers` is the discriminating instrument, and it is
    // calibrated in the same run with a same-size synthetic allocate/free through the identical path.
    const read = () => {
        const m = process.memoryUsage()
        return { rss: m.rss, arrayBuffers: m.arrayBuffers ?? null }
    }
    collect()
    const base = read()
    const compiled = new WebAssembly.Module(readFileSync(ENGINE))
    collect()
    const afterCompile = read()
    const packed = readFileSync(tablePath)
    let decompressed = zstdDecompressSync(packed.subarray(4))
    collect()
    const afterDecompress = read()
    const inst = new WebAssembly.Instance(compiled, {})
    const p = inst.exports.alloc(decompressed.length)
    new Uint8Array(inst.exports.memory.buffer, p, decompressed.length).set(decompressed)
    const ok = inst.exports.init_adopt(p, decompressed.length) === decompressed.length
    collect()
    const afterAdopt = read()
    const declaredLen = decompressed.length
    decompressed = null
    collect()
    const afterRelease = read()
    const ab = (x) => (x.arrayBuffers === null ? null : MiB(x.arrayBuffers - base.arrayBuffers))
    const recoveredArrayBuffers =
        afterAdopt.arrayBuffers === null ? null : MiB(afterAdopt.arrayBuffers - afterRelease.arrayBuffers)

    // INSTRUMENT CALIBRATION — a confusable POSITIVE through the identical counters. Without it the
    // probe cannot tell "the buffer stayed resident" from "the counter cannot see ANY release".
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

/**
 * Body shapes used for latency and for the memory high-water.
 *
 * ⚠ `whitespace256k` IS NOT PADDING. It is the shape that drives rule 2's peak: a 256-KiB run of
 * spaces is matched WHOLE by `\s+(?!\S)`, so the ordinary bound — rule 2's workspace scaling with the
 * largest PRE-TOKEN rather than the body, which `ascii256k` confirms — does not apply to it. B-L2
 * attributed that peak to the resulting single BPE word; B-L3's stage ladder measured the BPE share at
 * 3.06 MiB against 11.94 MiB inside the SPLIT CHAIN, and a control settles which part: 256 KiB matched
 * whole by the `[\p{L}\p{M}]+` arm costs ZERO. The driver is the backtracking stack `fancy-regex`
 * needs for the LOOKAHEAD, not unbounded repetition. Omitting the shape would report a comfortable
 * figure that one plausible input invalidates.
 *
 * ⚠ `join2_35m` EXISTS BECAUSE 256 KiB WAS NEVER THE REAL INPUT. Every Phase-B figure through B-L2 was
 * taken at 256 KiB — the largest body in the conformance oracle — and a production census showed the
 * ordinary body counter is not handed individual bodies at all: `countBatch` is "exactly one count of
 * `texts.join(' ')`", and the realized joined input reaches a measured 2,460,580 bytes while
 * individual bodies never exceeded 207,198. Measuring only at the oracle's largest row confused the
 * FIXTURE's worst case with the PRODUCT's. It goes last because the ladder is cumulative.
 */
const pad = (s, n) => s.repeat(Math.ceil(n / s.length)).slice(0, n)
const SHAPES = {
    ascii256k: pad("The quick brown fox, 123 jumps over 42 lazy dogs! ", 262144),
    whitespace256k: pad(" ", 262144),
    cjk256k: pad("这是一个测试，包含中文字符と日本語のテキスト。", 262144),
    join2_35m: pad("The quick brown fox, 123 jumps over 42 lazy dogs! ", 2460580),
}

const corpusBytes = readFileSync(path.join(FIXTURES, "corpus.json"))
const corpus = JSON.parse(corpusBytes.toString("utf8"))
if (corpus.cases.length !== corpus.caseCount) throw new Error("corpus population premise failed")
const byId = new Map(corpus.cases.map((c) => [c.id, c]))

function measureModel(model) {
    const stages = stageLocalization(model.table)

    const container = readFileSync(model.table)
    const declared = container.readUInt32LE(0)
    const t0 = performance.now()
    const table = zstdDecompressSync(container.subarray(4))
    if (table.length !== declared) {
        throw new Error(`container premise failed: ${table.length} != declared ${declared}`)
    }
    const h = header(table)
    if (h.magic !== "BPEC" || h.version !== 1) throw new Error("table header premise failed")
    if (h.rule !== model.rule) {
        throw new Error(`roster says rule ${model.rule}, table header says ${h.rule}`)
    }
    const { ex, bound } = bind(table)
    const coldMs = performance.now() - t0
    if (bound !== declared) throw new Error("init_adopt refused the table")
    // RULE BINDING, pre-bind and by SET membership — the product loader's own check.
    const mask = ex.rule_mask()
    if (((mask >>> (model.rule - 1)) & 1) !== 1) {
        throw new Error(`engine rule_mask 0x${mask.toString(16)} does not implement rule ${model.rule}`)
    }
    if (ex.table_bytes() !== declared) throw new Error("table_bytes disagrees with the bound length")
    const memAfterInit = ex.memory.buffer.byteLength
    const count = counter(ex)

    // --- conformance, premises asserted first --------------------------------------------------
    const expectBytes = readFileSync(path.join(FIXTURES, model.expect))
    const expect = JSON.parse(expectBytes.toString("utf8"))
    const rows = expect.expected
    if (!Array.isArray(rows) || rows.length !== expect.population) {
        throw new Error(`fixture population premise failed: ${rows?.length} vs ${expect.population}`)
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

    // --- latency and the memory ladder, per body shape ------------------------------------------
    //
    // ⚠ ON A FRESH INSTANCE, AND THAT IS THE WHOLE POINT OF THIS BLOCK. The first shape of this
    // ladder must be the first large body its instance has ever seen, or the reading attributes
    // nothing: the conformance pass above counts the oracle, the oracle CONTAINS 256-KiB bodies, and
    // WebAssembly linear memory never shrinks — so a ladder run on that instance starts already at
    // the peak and reports every shape as equal to the high-water. Measured exactly that way once:
    // it made a 256-KiB ASCII body look as costly as the adversarial whitespace shape, collapsing
    // the very distinction the residency figures below exist to draw.
    //
    // The cost of a second instance is one extra bound table for the duration of the run, and it buys
    // the only reading that can say WHICH shape drives the peak.
    const ladder = bind(zstdDecompressSync(container.subarray(4)))
    if (ladder.bound !== declared) throw new Error("ladder instance refused the table")
    const ladderCount = counter(ladder.ex)
    const shapes = {}
    const ladderSteadyBytes = ladder.ex.memory.buffer.byteLength
    for (const [shape, text] of Object.entries(SHAPES)) {
        const t1 = performance.now()
        const tokens = ladderCount(text)
        const firstMs = performance.now() - t1
        const warm = []
        for (let i = 0; i < 5; i++) {
            const s = performance.now()
            ladderCount(text)
            warm.push(performance.now() - s)
        }
        warm.sort((a, b) => a - b)
        // ⚠ CLAUSE (iii) OF THE MEMORY BOUND — A FRESH INSTANCE PER SHAPE, added at B-L3 item 1.
        //
        // The cumulative reading below and this one answer DIFFERENT QUESTIONS, which is why both are
        // kept rather than one replacing the other:
        //
        //   - cumulative  — "which shape was the FIRST to demand this much workspace", the attribution
        //                   the residency figures need, and only meaningful in SHAPES order;
        //   - fresh       — "what does THIS shape cost", which the cumulative reading CANNOT give,
        //                   because linear memory never shrinks so every later shape inherits the peak.
        //
        // Measured on Node 24 at B-L3, the difference is not cosmetic: GLM's cumulative row reads
        // 0.00 / 15.25 / 15.25 / 15.25 across the four shapes, which invites reading CJK and the
        // 2.35 MiB join as costing 15.25 MiB each. Their fresh cost is far lower; what the cumulative
        // row actually says is that neither exceeded the whitespace peak. Reporting only the
        // cumulative figure silently converts a high-water into a per-shape cost.
        const solo = bind(zstdDecompressSync(container.subarray(4)))
        if (solo.bound !== declared) throw new Error(`fresh ${shape} instance refused the table`)
        const soloSteady = solo.ex.memory.buffer.byteLength
        counter(solo.ex)(text)
        shapes[shape] = {
            tokens,
            firstMs: Math.round(firstMs * 10) / 10,
            warmMedianMs: Math.round(warm[2] * 10) / 10,
            // Cumulative on the ladder instance, in SHAPES order — so a rise here is attributable to
            // this shape being the first to demand that much workspace.
            linearMemoryAfterBytes: ladder.ex.memory.buffer.byteLength,
            // This shape alone, on an instance that has counted nothing else.
            freshSteadyBytes: soloSteady,
            freshGrowthBytes: solo.ex.memory.buffer.byteLength - soloSteady,
        }
    }
    // The upper bound: one instance that has seen the whole oracle AND every shape.
    const memHigh = Math.max(ex.memory.buffer.byteLength, ladder.ex.memory.buffer.byteLength)

    // --- negative controls, each through the identical WASM path --------------------------------
    //
    // A conformance pass through an instrument never shown to discriminate establishes nothing. Each
    // control names its witness BEFORE it runs, and the single-entry pair is retained precisely
    // because it FAILS to discriminate — that is the calibration, kept executable.
    const controlTable = zstdDecompressSync(container.subarray(4))
    const ch = header(controlTable)
    const off = mergesOffset(ch)

    function perturbRanks(predicate) {
        const t = Buffer.from(controlTable)
        let touched = 0
        for (let i = 0; i < ch.mergeCount; i++) {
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
        const probe = bind(perturbed)
        if (probe.bound !== perturbed.length) throw new Error("control table refused")
        const c = counter(probe.ex)
        let moved = 0
        for (let i = 0; i < texts.length; i++) if (c(texts[i]) !== rows[i].count) moved++
        return moved
    }
    function refuses(mutate) {
        const t = Buffer.from(controlTable)
        mutate(t)
        const probe = new WebAssembly.Instance(module, {})
        const p = probe.exports.alloc(t.length)
        new Uint8Array(probe.exports.memory.buffer, p, t.length).set(t)
        return probe.exports.init_adopt(p, t.length) === 0
    }

    const controls = []
    // TWO SINGLE-ENTRY CONTROLS, RETAINED BECAUSE THEY MOVE ZERO. B-L1 established the sharper
    // fact: one merge is below this corpus's resolution WHICHEVER quantity selects it — position in
    // a key-sorted table or the rank that actually governs merge order. Discrimination comes from
    // perturbing a BLOCK.
    {
        const { table: t, touched } = perturbRanks((_r, i) => i === 0)
        controls.push({
            name: "first-keyed-merge-demoted",
            witness: "merges[0] by key order",
            entriesTouched: touched,
            rowsMoved: movedRows(t),
            discriminates: false,
        })
    }
    {
        const { table: t, touched } = perturbRanks((r) => r === 0)
        controls.push({
            name: "rank-zero-demoted",
            witness: "merge rank, earliest-learned merge only",
            entriesTouched: touched,
            rowsMoved: movedRows(t),
            discriminates: false,
        })
    }
    for (const limit of [256, 20000]) {
        const { table: t, touched } = perturbRanks((r) => r < limit)
        controls.push({
            name: `ranks-below-${limit}-demoted`,
            witness: "merge rank (the merge-order key), perturbed over a block",
            entriesTouched: touched,
            rowsMoved: movedRows(t),
            discriminates: true,
        })
    }
    // ⚠ RULE-2 ONLY: REORDER THE SPLIT CHAIN. This is the control that reaches the layer B-L2 added;
    // every control above perturbs merges, which rule 1 shares, so without this one the regex chain
    // has no discriminating check at all.
    //
    // IT SWAPS THE FIRST AND LAST PATTERNS, and the first attempt — swapping the first TWO — is
    // recorded here because it MOVED ZERO ROWS and that zero measured nothing. Patterns 0 and 1 are
    // `\p{N}{1,3}` and the CJK range: DISJOINT character classes. `Isolated` splitting cuts at match
    // boundaries, so disjoint patterns produce the same partition in either order — the swap was
    // semantically inert, and would have reported "the chain order is unguarded" as a pass. The
    // witness has to be a pair whose classes OVERLAP: the last pattern's `[\p{L}\p{M}]+` arm matches
    // Han, and its optional `[^\r\n\p{L}\p{P}\p{S}]?` prefix matches a digit, so running it before
    // the digit and CJK splits genuinely re-partitions the text.
    if (ch.preBytes > 0) {
        const t = Buffer.from(controlTable)
        const base = 24 + 1024
        const stepCount = t.readUInt32LE(base)
        if (stepCount >= 2) {
            // Swap the first two patterns' bytes by rebuilding the region; lengths differ, so the
            // header lengths swap with them.
            const metas = []
            let po = base + 4 + stepCount * 8
            for (let i = 0; i < stepCount; i++) {
                const at = base + 4 + i * 8
                const len = t.readUInt32LE(at)
                metas.push({ at, len, off: po })
                po += len
            }
            const last = stepCount - 1
            const patterns = metas.map((m) => Buffer.from(controlTable.subarray(m.off, m.off + m.len)))
            const swapped = patterns.slice()
            swapped[0] = patterns[last]
            swapped[last] = patterns[0]
            let w = base + 4 + stepCount * 8
            for (let i = 0; i < stepCount; i++) {
                t.writeUInt32LE(swapped[i].length, base + 4 + i * 8)
                swapped[i].copy(t, w)
                w += swapped[i].length
            }
            controls.push({
                name: `split-patterns-0-and-${last}-swapped`,
                witness: "pre-tokenizer program: the ORDER of the split chain, merge table untouched",
                entriesTouched: 2,
                rowsMoved: movedRows(t),
                discriminates: true,
                supersedes:
                    "split-patterns-0-and-1-swapped, which moved 0 rows because those two patterns match disjoint classes",
            })
        }
    }
    // Witness: a WRONG RULE. The header's rule byte and the table's SHAPE must agree, so declaring
    // the other implemented rule must be refused on shape rather than counted under it.
    controls.push({
        name: `declared-as-rule-${model.rule === 1 ? 2 : 1}`,
        witness: "table header rule id vs the shape invariants that rule requires",
        refused: refuses((t) => t.writeUInt8(model.rule === 1 ? 2 : 1, 5)),
        discriminates: true,
    })
    // Witness: a rule this engine does not implement at all.
    controls.push({
        name: "unimplemented-rule-byte",
        witness: "table header rule id outside rule_mask",
        refused: refuses((t) => t.writeUInt8(0xee, 5)),
        discriminates: true,
    })
    // Witness: a TRUNCATED table. Layout equality must refuse rather than read a partial table.
    {
        const short = Buffer.from(controlTable.subarray(0, controlTable.length - 16))
        const probe = new WebAssembly.Instance(module, {})
        const p = probe.exports.alloc(short.length)
        new Uint8Array(probe.exports.memory.buffer, p, short.length).set(short)
        controls.push({
            name: "truncated-table",
            witness: "declared layout vs buffer length",
            refused: probe.exports.init_adopt(p, short.length) === 0,
            discriminates: true,
        })
    }

    return {
        name: model.name,
        note: model.note,
        rule: model.rule,
        ruleMask: mask,
        header: h,
        artifact: {
            dataFileBytes: container.length,
            dataFileSha256: sha(container),
            tableBytes: declared,
            tableSha256: sha(table),
        },
        wasmLinearMemory: {
            afterInitMiB: MiB(memAfterInit),
            afterInitBytes: memAfterInit,
            // Cross-check: the ladder instance bound the same table independently, so its steady
            // state must match. A divergence would mean binding is not deterministic, which would
            // invalidate every per-shape attribution below.
            ladderAfterInitBytes: ladderSteadyBytes,
            steadyIsDeterministic: ladderSteadyBytes === memAfterInit,
            highWaterMiB: MiB(memHigh),
            highWaterBytes: memHigh,
            tableShareOfHighWater: Math.round((declared / memHigh) * 1000) / 1000,
        },
        stageLocalization: stages,
        coldInitMs: Math.round(coldMs * 10) / 10,
        shapes,
        conformance: {
            fixture: model.expect,
            fixtureSha256: sha(expectBytes),
            population: rows.length,
            premiseFailures,
            pass,
            fail: failures.length,
            failures: failures.slice(0, 20),
            corpusSignature: sig.digest("hex"),
        },
        controls,
        // Held so the residency figure below can read every live instance's memory.
        _ex: ex,
    }
}

const models = MODELS.map(measureModel)

// --- the figure a stated bound turns on --------------------------------------------------------
//
// Each INSTANCE owns its own linear memory, so two models resident is the SUM of those. The compiled
// module is shared and does NOT live in linear memory — it is code space — and saying so is part of
// the figure rather than a footnote. Reported at three points because they differ by an order that
// matters: steady is what a session holds, the ASCII figure is a plausible large body, and the
// whitespace figure is the adversarial shape that defeats rule 2's pre-token bound.
const residency = {
    perInstance: models.map((m) => ({
        name: m.name,
        steadyBytes: m.wasmLinearMemory.afterInitBytes,
        afterAscii256kBytes: m.shapes.ascii256k.linearMemoryAfterBytes,
        highWaterBytes: m.wasmLinearMemory.highWaterBytes,
    })),
    totalSteadyMiB: MiB(models.reduce((a, m) => a + m.wasmLinearMemory.afterInitBytes, 0)),
    totalAfterAscii256kMiB: MiB(models.reduce((a, m) => a + m.shapes.ascii256k.linearMemoryAfterBytes, 0)),
    totalHighWaterMiB: MiB(models.reduce((a, m) => a + m.wasmLinearMemory.highWaterBytes, 0)),
    sharedCompiledModuleArtifactBytes: engineBytes.length,
    note: "linear memory only; the one shared compiled module is code space and is excluded",
    ceilingMiB: 29,
}
residency.withinCeilingSteady = residency.totalSteadyMiB <= residency.ceilingMiB
residency.withinCeilingAscii = residency.totalAfterAscii256kMiB <= residency.ceilingMiB
residency.withinCeilingHighWater = residency.totalHighWaterMiB <= residency.ceilingMiB

collect()
const rssAfterWork = process.memoryUsage.rss()

console.log(
    JSON.stringify(
        {
            label: LABEL,
            runtime,
            platform: `${process.platform}-${process.arch}`,
            bindingMode: "host zstd decompress + adopt-in-place",
            engine: {
                wasmBytes: engineBytes.length,
                sha256: sha(engineBytes),
                // One module compiled, two vocabularies bound through it.
                compiledModules: 1,
                boundInstances: models.length,
            },
            models: models.map(({ _ex, ...rest }) => rest),
            twoModelResidency: residency,
            hostRss: {
                baselineMiB: MiB(rssBase),
                afterWorkDeltaMiB: MiB(rssAfterWork - rssBase),
                note: "whole-run and CONTAMINATED by harness retention; stageLocalization is the honest read",
            },
        },
        null,
        2,
    ),
)
