// CP-ctx-058 Phase B — offline packer for rule `tiktoken` (Kimi K3's rule).
//
// WHY THIS PACKER IS SHAPED UNLIKE THE OTHER TWO
//
// `pack-hf-bpe-spm` and `pack-hf-bpe-bytelevel` both resolve merge PAIRS offline into
// (leftId, rightId) -> (rank, newId), which is why their tables carry ids and ranks and no upstream
// surface strings at all. tiktoken has no merges list to resolve. Its `mergeable_ranks` maps a BYTE
// STRING to a rank and its merge loop looks up the CONCATENATION of two adjacent byte strings
// (`tiktoken/_educational.py:98-99`), so the runtime must be able to ask "what rank does this byte
// slice have" for arbitrary slices of the body. There is no id-pair form of that question.
//
// So this table carries the whole vocabulary's surface forms — 163,584 of them, 1,105,983 decoded
// bytes. That is the largest redistribution fact in Phase B and it is LIVE INPUT TO DD-4, not a
// settled matter: GLM already falsified NOTICES.md §3's "no upstream token surface forms" claim
// with 893 surfaces, and Kimi carries the entire vocabulary under a NON-OSI licence.
//
// The same section serves the whole-piece short-circuit (`_encode_ordinary_native` looks each
// pre-token up whole before running BPE), so no second section exists for it — measured
// count-inert for this vocabulary besides: all 163,584 surfaces reconstruct to exactly one symbol
// under plain BPE, against GLM's 893 that do not.
//
// RUN OFFLINE, NEVER AT RUNTIME. `tiktoken.model` and `tokenization_kimi.py` are not vendored by
// this package; both are pinned by digest and read from scratch.
//
// Container: [u32 LE uncompressedLength][zstd frame] — as the other two.
//
// Table layout ("BPEC" v1, little-endian) — mirrored in tools/bpec-wasm/src/lib.rs:
//   0   magic "BPEC" 4 B | 4 version u8 | 5 ruleId u8 | 6 flags u8 | 7 rsv u8
//   8   unkId u32 (absent) | 12 charCount u32 (0) | 16 mergeCount u32 (0) | 20 preBytes u32
//   24  byteIds[256] u32 — all 0xFFFFFFFF, UNUSED by this rule and required so by the engine
//   ..  pre-tokenizer program: stepCount u32, step headers, pattern bytes, 4-byte aligned
//   ..  surfs: surfCount u32 | blobBytes u32 | outerChunk u32 | maxRun u32
//       .. (surfCount+1) x u32 offsets | surfCount x u32 ranks | blob, padded to 4
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { createHash } from "node:crypto"
import { zstdCompressSync, zstdDecompressSync } from "node:zlib"
import path from "node:path"

/** Rule name -> the byte the engine checks in the table header. Engine: `RULE_TIKTOKEN = 3`. */
const RULE_IDS = { "tiktoken-r1": 3 }
/** Engine: `BEHAVIOR_MATCHED_ONLY = 2` — tiktoken's `find_iter` drops the gaps between matches. */
const BEHAVIOR_MATCHED_ONLY = 2
/** Engine: `FLAG_TIKTOKEN_RANKS = 16`. */
const FLAG_TIKTOKEN_RANKS = 16

function fail(message) {
    console.error(`pack-tiktoken: ${message}`)
    process.exit(1)
}

function arg(name, required = true) {
    const at = process.argv.indexOf(`--${name}`)
    if (at === -1 || at + 1 >= process.argv.length) {
        if (required) fail(`missing --${name}`)
        return undefined
    }
    return process.argv[at + 1]
}

const SRC = arg("source")
const OUT = arg("out")
const RULE = arg("rule")
const EXPECT_SHA = arg("source-sha256")
const EXPECT_BYTES = Number(arg("source-bytes"))
const WRAPPER = arg("wrapper")
const WRAPPER_SHA = arg("wrapper-sha256")
const WRAPPER_BYTES = Number(arg("wrapper-bytes"))
const EXPECT_PATTERN_SHA = arg("pattern-sha256")

const ruleByte = RULE_IDS[RULE]
if (ruleByte === undefined) fail(`unknown --rule ${JSON.stringify(RULE)}`)

// --- PREMISE FIRST -------------------------------------------------------------------------------
// Both pins are asserted before either file is interpreted as anything. A packer that parsed first
// and checked later could emit a plausible table from the wrong vocabulary and only then complain.
const raw = readFileSync(SRC)
const srcSha = createHash("sha256").update(raw).digest("hex")
if (raw.length !== EXPECT_BYTES || srcSha !== EXPECT_SHA) {
    fail(`source pin mismatch: expected ${EXPECT_BYTES} bytes/${EXPECT_SHA}, got ${raw.length} bytes/${srcSha}`)
}
const wrapperRaw = readFileSync(WRAPPER)
const wrapperSha = createHash("sha256").update(wrapperRaw).digest("hex")
if (wrapperRaw.length !== WRAPPER_BYTES || wrapperSha !== WRAPPER_SHA) {
    fail(`wrapper pin mismatch: expected ${WRAPPER_BYTES} bytes/${WRAPPER_SHA}, got ${wrapperRaw.length} bytes/${wrapperSha}`)
}

// --- the rule's OTHER half, taken verbatim from the pinned wrapper --------------------------------
// The pattern and the two chunk constants are as much the counting rule as the ranks are, and they
// live in `tokenization_kimi.py` rather than beside the vocabulary. They are EXTRACTED here rather
// than retyped into this file, for the same reason the other two packers copy pattern bytes out of
// the pinned `tokenizer.json`: nothing retypes a regex, so no transcription error is possible.
const wrapperText = wrapperRaw.toString("utf8")
const patBlock = wrapperText.match(/pat_str\s*=\s*"\|"\.join\(\[([\s\S]*?)\]\)/)
if (!patBlock) fail("could not locate `pat_str = \"|\".join([...])` in the pinned wrapper")
// Python RAW triple-quoted strings: the bytes between the delimiters are the pattern, verbatim.
const alternatives = [...patBlock[1].matchAll(/r"""([\s\S]*?)"""/g)].map((m) => m[1])
if (alternatives.length === 0) fail("no r\"\"\"...\"\"\" alternatives found in the pat_str block")
const pattern = alternatives.join("|")
const patternBuf = Buffer.from(pattern, "utf8")
const patternSha = createHash("sha256").update(patternBuf).digest("hex")
if (EXPECT_PATTERN_SHA && patternSha !== EXPECT_PATTERN_SHA) {
    fail(`pattern pin mismatch: expected ${EXPECT_PATTERN_SHA}, got ${patternSha} (${patternBuf.length} bytes)`)
}

function pyIntConst(name) {
    const m = wrapperText.match(new RegExp(`${name}\\s*=\\s*([0-9_]+)`))
    if (!m) fail(`could not locate ${name} in the pinned wrapper`)
    return Number(m[1].replace(/_/g, ""))
}
const outerChunk = pyIntConst("TIKTOKEN_MAX_ENCODE_CHARS")
const maxRun = pyIntConst("MAX_NO_WHITESPACES_CHARS")
if (!Number.isSafeInteger(outerChunk) || outerChunk <= 0) fail(`bad outer chunk ${outerChunk}`)
if (!Number.isSafeInteger(maxRun) || maxRun <= 0) fail(`bad max run ${maxRun}`)

// --- the vocabulary ------------------------------------------------------------------------------
// `tiktoken.model` is one `base64(surface) rank` pair per line. Decoded surfaces are what the
// runtime compares against, because `count_tiktoken_piece` is handed a slice of the original body.
const surfaces = []
const seen = new Set()
for (const line of raw.toString("latin1").split("\n")) {
    if (!line.trim()) continue
    const sp = line.indexOf(" ")
    if (sp === -1) fail(`malformed vocabulary line: ${JSON.stringify(line.slice(0, 40))}`)
    const bytes = Buffer.from(line.slice(0, sp), "base64")
    const rank = Number(line.slice(sp + 1))
    if (!Number.isSafeInteger(rank) || rank < 0) fail(`malformed rank in line ${JSON.stringify(line.slice(0, 40))}`)
    if (rank === 0xffffffff) fail("a rank collides with the engine's absent-sentinel")
    const key = bytes.toString("latin1")
    if (seen.has(key)) fail(`duplicate surface in vocabulary: ${JSON.stringify(key.slice(0, 24))}`)
    seen.add(key)
    surfaces.push([bytes, rank])
}

// Rule-shape assertions. These four facts together define what this rule can count, and a
// vocabulary violating any of them is NOT this rule however well it parses.
const ranksSeen = new Set(surfaces.map((s) => s[1]))
if (ranksSeen.size !== surfaces.length) fail("ranks are not unique")
for (let i = 0; i < surfaces.length; i++) {
    if (!ranksSeen.has(i)) fail(`ranks are not contiguous 0..N-1 (missing ${i})`)
}
const singles = surfaces.filter(([b]) => b.length === 1)
if (singles.length !== 256) {
    // tiktoken seeds all 256 single bytes (`_educational.py:126-127`) and `byte_pair_encode`
    // ASSERTS on a piece it cannot map, so a gap here is a vocabulary this rule cannot execute.
    fail(`expected all 256 single-byte entries, found ${singles.length}`)
}

// Byte-lexicographic order is the engine's binary-search precondition; it validates it at bind, and
// this is where it is established.
surfaces.sort((a, b) => Buffer.compare(a[0], b[0]))
for (let i = 1; i < surfaces.length; i++) {
    if (Buffer.compare(surfaces[i - 1][0], surfaces[i][0]) >= 0) fail("surfaces are not strictly ascending after sort")
}

// --- emit ----------------------------------------------------------------------------------------
const HEAD = 24 + 1024
const stepCount = 1
const preUsed = 4 + stepCount * 8 + patternBuf.length
const PRE = Math.ceil(preUsed / 4) * 4
const blobBytes = surfaces.reduce((n, [b]) => n + b.length, 0)
const SECT = 16 + (surfaces.length + 1) * 4 + surfaces.length * 4 + Math.ceil(blobBytes / 4) * 4
const table = Buffer.alloc(HEAD + PRE + SECT)

table.write("BPEC", 0, "ascii")
table.writeUInt8(1, 4)
table.writeUInt8(ruleByte, 5)
table.writeUInt8(FLAG_TIKTOKEN_RANKS, 6)
table.writeUInt8(0, 7)
table.writeUInt32LE(0xffffffff, 8) // unkId absent
table.writeUInt32LE(0, 12) // charCount — rule 3 has no character table
table.writeUInt32LE(0, 16) // mergeCount — rule 3 has NO merges table at all
table.writeUInt32LE(PRE, 20)
for (let b = 0; b < 256; b++) table.writeUInt32LE(0xffffffff, 24 + b * 4) // byteIds unused

table.writeUInt32LE(stepCount, HEAD)
table.writeUInt32LE(patternBuf.length, HEAD + 4)
table.writeUInt8(BEHAVIOR_MATCHED_ONLY, HEAD + 8)
table.writeUInt8(0, HEAD + 9)
table.writeUInt16LE(0, HEAD + 10)
patternBuf.copy(table, HEAD + 4 + stepCount * 8)

let o = HEAD + PRE
table.writeUInt32LE(surfaces.length, o)
table.writeUInt32LE(blobBytes, o + 4)
table.writeUInt32LE(outerChunk, o + 8)
table.writeUInt32LE(maxRun, o + 12)
const offsetsOff = o + 16
const ranksOff = offsetsOff + (surfaces.length + 1) * 4
const blobOff = ranksOff + surfaces.length * 4
let at = 0
for (let i = 0; i < surfaces.length; i++) {
    table.writeUInt32LE(at, offsetsOff + i * 4)
    table.writeUInt32LE(surfaces[i][1], ranksOff + i * 4)
    surfaces[i][0].copy(table, blobOff + at)
    at += surfaces[i][0].length
}
table.writeUInt32LE(at, offsetsOff + surfaces.length * 4)
if (at !== blobBytes) fail("blob arithmetic mismatch")
if (blobOff + Math.ceil(blobBytes / 4) * 4 !== table.length) fail("layout arithmetic mismatch")

const frame = zstdCompressSync(table, { params: { 100: 19 } }) // 100 = ZSTD_c_compressionLevel
const container = Buffer.alloc(4 + frame.length)
container.writeUInt32LE(table.length, 0)
frame.copy(container, 4)

// ROUND-TRIP BEFORE PUBLISHING — a container this host can write but cannot read is far cheaper to
// catch here than as a preparation failure in a session.
const back = zstdDecompressSync(container.subarray(4))
if (back.length !== table.length || !back.equals(table)) fail("container failed its own round-trip")

mkdirSync(path.dirname(OUT), { recursive: true })
writeFileSync(OUT, container)

console.log(
    JSON.stringify(
        {
            rule: RULE,
            ruleByte,
            source: { file: path.basename(SRC), bytes: raw.length, sha256: srcSha },
            wrapper: { file: path.basename(WRAPPER), bytes: wrapperRaw.length, sha256: wrapperSha },
            pattern: { bytes: patternBuf.length, sha256: patternSha, alternatives: alternatives.length },
            chunking: { outerChunk, maxRun },
            vocabSize: surfaces.length,
            singleByteEntries: singles.length,
            // `Math.max(...array)` spreads one argument per entry and overflows the call stack at
            // this vocabulary's size; a fold is the form that scales.
            surfaces: { count: surfaces.length, blobBytes, longest: surfaces.reduce((n, [b]) => (b.length > n ? b.length : n), 0) },
            table: {
                bytes: table.length,
                sha256: createHash("sha256").update(table).digest("hex"),
                breakdown: {
                    header: HEAD,
                    preTokenizer: PRE,
                    section: SECT,
                    sectionHeader: 16,
                    offsets: (surfaces.length + 1) * 4,
                    ranks: surfaces.length * 4,
                    blob: Math.ceil(blobBytes / 4) * 4,
                },
            },
            output: {
                file: path.basename(OUT),
                bytes: container.length,
                sha256: createHash("sha256").update(container).digest("hex"),
            },
        },
        null,
        2,
    ),
)
