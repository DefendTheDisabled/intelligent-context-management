// CP-ctx-058 Phase B, B-L3 item 1 — the exhaustive `ignore_merges` check, and the control that
// proves conformance cannot stand in for it.
//
// ============================================================================================
// WHY THIS IS NOT A SUITE LEAF
// ============================================================================================
//
// Two reasons, both structural rather than about speed.
//
//   1. IT NEEDS THE PINNED 20 MB UPSTREAM `tokenizer.json`, which is deliberately not vendored —
//      the shipped table carries a 893-surface REDUCTION, and re-vendoring the vocabulary to test
//      the reduction would defeat the point of having one.
//   2. IT PERTURBS A PACKED TABLE. The inventory pins those bytes, so a perturbed-but-VALID table
//      cannot be driven through the facade at all. That boundary is B-L2's and is kept.
//
// ============================================================================================
// WHAT IT ESTABLISHES THAT THE 229-ROW ORACLE CANNOT
// ============================================================================================
//
// THE ORACLE IS BLIND TO `ignore_merges`. This script MEASURES that rather than asserting it: it
// strips the flag and the section from GLM's table and re-scores all 229 rows. The result is
// 229/229 with zero rows moved — no oracle row contains a pre-token whose count the feature
// changes. So "disable the feature" is a control that reads exactly like a healthy one, and a
// landing that cited 229/229 as evidence the feature works would be citing nothing.
//
// The exhaustive check closes it from the correct side. For every vocabulary surface that the split
// chain emits as ONE whole pre-token, HuggingFace's `ignore_merges` emits exactly one token, so the
// engine must return 1. That single assertion covers both halves of the reduction:
//
//   - a surface IN the stored set passes via the short-circuit;
//   - a surface OUTSIDE it passes only if plain BPE really does collapse it to one symbol, which is
//     precisely the premise the reduction rests on.
//
// THE ASYMMETRY IS THE ARGUMENT. A MISSING surface — the unsafe error, where the runtime counts >1
// and the real tokenizer counts 1 — cannot survive this check: it takes no short-circuit, runs BPE,
// returns >1, and fails. A SPARE surface is invisible here and costs only bytes. So the check is
// exactly aligned with the direction that matters.
//
// Usage (the source is pinned, and its digest is asserted before it is read as structure):
//   node testing/model-tokenizers/cp-ctx-058/verify-ignore-merges.mjs --source <glm tokenizer.json>
import { readFileSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { zstdDecompressSync } from "node:zlib"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG = path.resolve(HERE, "..", "..", "..")
const ASSETS = path.join(PKG, "lib", "accounting", "assets")
const FIXTURES = path.join(PKG, "tests", "fixtures", "cp058-phase-b")

function arg(name, fallback) {
    const at = process.argv.indexOf(`--${name}`)
    if (at !== -1 && at + 1 < process.argv.length) return process.argv[at + 1]
    if (fallback !== undefined) return fallback
    throw new Error(`missing --${name}`)
}
const SOURCE = arg("source")
const OUT = arg("out", path.join(HERE, "results", "ignore-merges-exhaustive.json"))
const EXPECT_SHA = "19e773648cb4e65de8660ea6365e10acca112d42a854923df93db4a6f333a82d"
const EXPECT_BYTES = 20217442

const raw = readFileSync(SOURCE)
const srcSha = createHash("sha256").update(raw).digest("hex")
if (raw.length !== EXPECT_BYTES || srcSha !== EXPECT_SHA) {
    throw new Error(`source pin mismatch: expected ${EXPECT_BYTES}/${EXPECT_SHA}, got ${raw.length}/${srcSha}`)
}

const HEAD = 24 + 1024
const FLAG_IGNORE_MERGES = 8
const engineBytes = readFileSync(path.join(ASSETS, "bpec_wasm.wasm"))
const module = new WebAssembly.Module(engineBytes)
const enc = new TextEncoder()

function openTable(buf) {
    const ex = new WebAssembly.Instance(module, {}).exports
    const p = ex.alloc(buf.length)
    new Uint8Array(ex.memory.buffer, p, buf.length).set(buf)
    if (ex.init_adopt(p, buf.length) !== buf.length) return null
    return (text) => {
        const b = enc.encode(text)
        const q = ex.alloc(b.length)
        new Uint8Array(ex.memory.buffer, q, b.length).set(b)
        const n = ex.count(q, b.length)
        ex.dealloc(q, b.length)
        return n
    }
}

const container = readFileSync(path.join(ASSETS, "glm-5-3", "glm-5-3.bpec.zst"))
const shipped = Buffer.from(zstdDecompressSync(container.subarray(4)))
const preBytes = shipped.readUInt32LE(20)
const mergesEnd = HEAD + preBytes + shipped.readUInt32LE(12) * 8 + shipped.readUInt32LE(16) * 16

/** The same table with the flag cleared and the section truncated away — the blindness control. */
const stripped = Buffer.from(shipped.subarray(0, mergesEnd))
stripped[6] &= ~FLAG_IGNORE_MERGES

const withFeature = openTable(shipped)
const withoutFeature = openTable(stripped)
if (!withFeature || !withoutFeature) throw new Error("a control table failed to bind")

// --- CONTROL: does the oracle move at all when the feature is removed? -------------------------
const wf = (s) => s.toWellFormed()
const corpus = JSON.parse(readFileSync(path.join(FIXTURES, "corpus.json"), "utf8"))
const byId = new Map(corpus.cases.map((c) => [c.id, c]))
const oracle = JSON.parse(readFileSync(path.join(FIXTURES, "glm53Literal.json"), "utf8"))
let onOk = 0
let offOk = 0
let moved = 0
for (const row of oracle.expected) {
    const text = wf(byId.get(row.id).text)
    const on = withFeature(text)
    const off = withoutFeature(text)
    if (on === row.count) onOk++
    if (off === row.count) offOk++
    if (on !== off) moved++
}

// --- the vocabulary, decoded ---------------------------------------------------------------------
const vocab = JSON.parse(raw.toString("utf8")).model.vocab
function bytesChar() {
    const bs = []
    for (let b = 0x21; b <= 0x7e; b++) bs.push(b)
    for (let b = 0xa1; b <= 0xac; b++) bs.push(b)
    for (let b = 0xae; b <= 0xff; b++) bs.push(b)
    const cs = bs.slice()
    let extra = 0
    for (let b = 0; b <= 0xff; b++) if (!bs.includes(b)) { bs.push(b); cs.push(256 + extra); extra += 1 }
    const map = new Array(256)
    for (let i = 0; i < bs.length; i++) map[bs[i]] = String.fromCodePoint(cs[i])
    return map
}
const alphabet = bytesChar()
const charToByte = new Map()
for (let b = 0; b < 256; b++) charToByte.set(alphabet[b], b)

// ⚠ `ignoreBOM: true` IS LOAD-BEARING. The default strips a leading U+FEFF, so the vocabulary entry
// `ï»¿ï»¿ï»¿ï»¿` (4 x EF BB BF) would decode to THREE U+FEFF and this check would feed the engine a
// 9-byte string that is not a vocabulary entry at all. That produced the single apparent failure in
// B-L3's first run of this check — an instrument artifact, diagnosed rather than explained away.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

// The split pattern is taken VERBATIM out of the packed table rather than retyped, so this check
// cannot drift from the rule it is checking.
const patternLength = shipped.readUInt32LE(HEAD + 4)
const pattern = shipped.subarray(HEAD + 12, HEAD + 12 + patternLength).toString("utf8")
const re = new RegExp(pattern, "gu")

/** `SplitDelimiterBehavior::Isolated`: matched pieces AND unmatched gaps survive, empties dropped. */
function splitsWhole(text) {
    re.lastIndex = 0
    const first = re.exec(text)
    return first !== null && first.index === 0 && first[0].length === text.length
}

let undecodable = 0
let notWhole = 0
let whole = 0
const failures = []
let strippedFailures = 0
for (const surface of Object.keys(vocab)) {
    const chars = Array.from(surface)
    const bytes = Buffer.alloc(chars.length)
    let ok = true
    for (let i = 0; i < chars.length; i++) {
        const b = charToByte.get(chars[i])
        if (b === undefined) { ok = false; break }
        bytes[i] = b
    }
    if (!ok) { undecodable++; continue }
    let text
    try { text = utf8.decode(bytes) } catch { undecodable++; continue }
    if (!splitsWhole(text)) { notWhole++; continue }
    whole++
    if (withFeature(text) !== 1) failures.push({ surface, got: withFeature(text) })
    if (withoutFeature(text) !== 1) strippedFailures++
}

const result = {
    landing: "CP-ctx-058 B-L3 item 1",
    generated: new Date().toISOString(),
    source: { file: path.basename(SOURCE), bytes: raw.length, sha256: srcSha },
    engine: { bytes: engineBytes.length, sha256: createHash("sha256").update(engineBytes).digest("hex") },
    table: { container: container.length, decompressed: shipped.length },
    oracleBlindness: {
        note: "The 229-row oracle contains NO row whose count `ignore_merges` changes, so disabling the feature is a control that reads exactly like a healthy one.",
        withFeature: `${onOk}/${oracle.population}`,
        withoutFeature: `${offOk}/${oracle.population}`,
        rowsMoved: moved,
    },
    exhaustive: {
        vocabEntries: Object.keys(vocab).length,
        undecodableOrNotUtf8: undecodable,
        notAWholePreToken: notWhole,
        wholePreTokensChecked: whole,
        failuresWithFeature: failures.length,
        failuresWithFeatureStripped: strippedFailures,
        note: "`failuresWithFeatureStripped` is the FIRING CONTROL: it must be ~893, or this check is blind and its zero means nothing.",
        sample: failures.slice(0, 5),
    },
}
writeFileSync(OUT, `${JSON.stringify(result, null, 4)}\n`)
console.log(JSON.stringify(result, null, 2))
if (failures.length !== 0) process.exit(1)
if (strippedFailures < 100) {
    console.error("ABORT: the stripped-table control did not fire; a zero above would be meaningless.")
    process.exit(1)
}
