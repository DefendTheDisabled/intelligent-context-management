// CP-ctx-058 Phase B — offline packer for rule `hf-bpe-spm` (Gemma-4's rule).
//
// WHAT THIS PRODUCES, AND WHY THE SHAPE MATTERS
//
// The output IS the runtime's in-memory form. The WASM core decompresses nothing and parses
// nothing: the host hands it these exact bytes and it indexes them in place. So resident cost
// equals the packed size, and the packed size is a property of the vocabulary rather than of the
// representation. That is the whole reason Phase B's JavaScript form (130-410 MiB resident per
// model) could be replaced at ~9 MiB.
//
// RUN OFFLINE, NEVER AT RUNTIME. The upstream `tokenizer.json` is not vendored by this package;
// it is fetched from ICM Git `c7f6f2f` into scratch for a pack and verified against the pin below
// before a single byte is read as structure.
//
// Container: [u32 LE uncompressedLength][zstd frame]. The length prefix lets the host pre-size its
// decompression target exactly and refuse a frame that disagrees, without trusting the frame header.
//
// Table layout ("BPEC" v1, little-endian) - mirrored in tools/bpec-wasm/src/lib.rs:
//   0   magic "BPEC" 4 B | 4 version u8 | 5 ruleId u8 | 6 flags u8 | 7 rsv u8
//   8   unkId u32 (0xFFFFFFFF absent) | 12 charCount u32 | 16 mergeCount u32 | 20 rsv u32
//   24  byteFallbackIds[256] u32 -> 1024 B
//   ..  chars:  charCount  x { u32 codepoint, u32 id }                    sorted by codepoint
//   ..  merges: mergeCount x { u64 (left<<32|right), u32 rank, u32 newId } sorted by key
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { createHash } from "node:crypto"
import { zstdCompressSync, zstdDecompressSync } from "node:zlib"
import path from "node:path"

/** Rule name -> the byte the engine checks in the table header. Engine: `RULE_HF_BPE_SPM = 1`. */
const RULE_IDS = { "hf-bpe-spm-r1": 1 }

function fail(message) {
    console.error(`pack-hf-bpe-spm: ${message}`)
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

const ruleByte = RULE_IDS[RULE]
if (ruleByte === undefined) fail(`unknown --rule ${JSON.stringify(RULE)}`)

// --- PREMISE FIRST -----------------------------------------------------------------------------
// The pin is asserted before the file is interpreted as anything. A packer that parsed first and
// checked later could emit a plausible table from the wrong vocabulary and only then complain.
const raw = readFileSync(SRC)
const srcSha = createHash("sha256").update(raw).digest("hex")
if (raw.length !== EXPECT_BYTES || srcSha !== EXPECT_SHA) {
    fail(
        `source pin mismatch: expected ${EXPECT_BYTES} bytes/${EXPECT_SHA}, got ${raw.length} bytes/${srcSha}`,
    )
}

const j = JSON.parse(raw.toString("utf8"))
const m = j.model
if (m?.type !== "BPE") fail(`unexpected model.type ${m?.type}`)
if (m.dropout != null) fail("dropout is not supported by this rule")

// Rule-shape assertions. `hf-bpe-spm` is defined by these four facts together, and a vocabulary
// that violates any of them is NOT this rule however well it parses. Asserting them here keeps a
// silently-wrong table from ever reaching a digest.
if (m.ignore_merges) fail("ignore_merges is an R1 (`hf-bpe-bytelevel`) feature, not hf-bpe-spm")
const normalizer = j.normalizer
const replacesSpace =
    normalizer?.type === "Replace" &&
    normalizer?.pattern?.String === " " &&
    normalizer?.content === "\u2581"
if (!replacesSpace) {
    fail("hf-bpe-spm requires a Replace(' ' -> U+2581) normalizer; this vocabulary has none")
}

const vocab = m.vocab
const merges = m.merges
if (!Array.isArray(merges) || !Array.isArray(merges[0])) fail("expected pair-array merges")

// --- single-character initial symbols ----------------------------------------------------------
// HF BPE initialises a word by looking up each Unicode scalar; only single-scalar vocabulary
// entries can ever BE an initial symbol. Everything else is reachable only through a merge.
const chars = []
for (const [tok, id] of Object.entries(vocab)) {
    const cps = Array.from(tok)
    if (cps.length === 1) chars.push([cps[0].codePointAt(0), id])
}
chars.sort((a, b) => a[0] - b[0])
for (let i = 1; i < chars.length; i++) {
    if (chars[i][0] === chars[i - 1][0]) fail(`duplicate single-character entry U+${chars[i][0].toString(16)}`)
}

// --- byte fallback -----------------------------------------------------------------------------
const byteIds = new Uint32Array(256).fill(0xffffffff)
let byteFallbackPresent = 0
for (let b = 0; b < 256; b++) {
    const t = `<0x${b.toString(16).toUpperCase().padStart(2, "0")}>`
    if (Object.hasOwn(vocab, t)) {
        byteIds[b] = vocab[t]
        byteFallbackPresent++
    }
}
if (m.byte_fallback && byteFallbackPresent !== 256) {
    fail(`byte_fallback is declared but only ${byteFallbackPresent}/256 byte tokens are present`)
}

// --- merges ------------------------------------------------------------------------------------
// Offline resolution of string pairs into (leftId, rightId) -> (rank, newId). The RUNTIME NEVER
// SEES A VOCABULARY STRING - which is also what keeps this table free of upstream token surface
// forms (DD-4 input: this rule ships codepoints, ids and ranks only).
const entries = []
let unresolved = 0
for (let rank = 0; rank < merges.length; rank++) {
    const [l, r] = merges[rank]
    const li = vocab[l]
    const ri = vocab[r]
    const ni = vocab[l + r]
    if (li === undefined || ri === undefined || ni === undefined) {
        unresolved++
        continue
    }
    entries.push([(BigInt(li) << 32n) | BigInt(ri), rank, ni])
}
entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
for (let i = 1; i < entries.length; i++) {
    if (entries[i][0] === entries[i - 1][0]) fail("duplicate merge key - rule ambiguity")
}

// --- emit --------------------------------------------------------------------------------------
const HEAD = 24 + 1024
const CHARS = chars.length * 8
const MERGES = entries.length * 16
const table = Buffer.alloc(HEAD + CHARS + MERGES)
table.write("BPEC", 0, "ascii")
table.writeUInt8(1, 4)
table.writeUInt8(ruleByte, 5)
table.writeUInt8((m.byte_fallback ? 1 : 0) | (m.fuse_unk ? 2 : 0), 6)
table.writeUInt8(0, 7)
table.writeUInt32LE(
    m.unk_token != null && vocab[m.unk_token] !== undefined ? vocab[m.unk_token] : 0xffffffff,
    8,
)
table.writeUInt32LE(chars.length, 12)
table.writeUInt32LE(entries.length, 16)
table.writeUInt32LE(0, 20)
for (let b = 0; b < 256; b++) table.writeUInt32LE(byteIds[b], 24 + b * 4)
let o = HEAD
for (const [cp, id] of chars) {
    table.writeUInt32LE(cp, o)
    table.writeUInt32LE(id, o + 4)
    o += 8
}
for (const [key, rank, nid] of entries) {
    table.writeBigUInt64LE(key, o)
    table.writeUInt32LE(rank, o + 8)
    table.writeUInt32LE(nid, o + 12)
    o += 16
}
if (o !== table.length) fail("layout arithmetic mismatch")

const frame = zstdCompressSync(table, { params: { 100: 19 } }) // 100 = ZSTD_c_compressionLevel
const container = Buffer.alloc(4 + frame.length)
container.writeUInt32LE(table.length, 0)
frame.copy(container, 4)

// ROUND-TRIP BEFORE PUBLISHING. The packer is the only place that can catch a container this host
// can write but cannot read; a mismatch here is far cheaper than a preparation failure in a session.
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
            vocabSize: Object.keys(vocab).length,
            mergeCountDeclared: merges.length,
            mergeCountPacked: entries.length,
            mergesUnresolved: unresolved,
            singleCharEntries: chars.length,
            byteFallbackEntriesFound: byteFallbackPresent,
            flags: { byteFallback: !!m.byte_fallback, fuseUnk: !!m.fuse_unk },
            table: {
                bytes: table.length,
                sha256: createHash("sha256").update(table).digest("hex"),
                breakdown: { header: HEAD, chars: CHARS, merges: MERGES },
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
