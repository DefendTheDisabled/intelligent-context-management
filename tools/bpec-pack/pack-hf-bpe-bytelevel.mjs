// CP-ctx-058 Phase B — offline packer for rule `hf-bpe-bytelevel` (DeepSeek V4 Pro's rule; GLM-5.3
// joins it at B-L3).
//
// WHAT THIS RULE IS, AND HOW IT DIFFERS FROM `hf-bpe-spm`
//
// R2 (`pack-hf-bpe-spm.mjs`) normalizes `' '` to U+2581 and BPEs the WHOLE body as one word over
// Unicode scalars. R1 instead splits the body with a chain of regex `Split` pre-tokenizers and then
// ByteLevel-encodes each piece, so every initial symbol is one BYTE. Two consequences shape this
// file:
//
//   1. THERE IS NO CHARACTER TABLE. ByteLevel maps each of the 256 bytes to a distinct Unicode
//      scalar that the vocabulary carries as a single-scalar entry, so `byteIds[256]` — the array
//      R2 uses for byte FALLBACK — is R1's PRIMARY initialization, consulted per byte. `charCount`
//      is therefore 0, and the packed table carries no vocabulary surface form at all (DD-4 input:
//      ids and ranks only, exactly as Gemma's does).
//   2. THE PATTERNS TRAVEL IN THE TABLE, NOT IN THE ENGINE. GLM's split chain is not DeepSeek's, so
//      a rule that hard-coded one model's patterns would need a rule per model — defeating the
//      "add a model, ship a data file" property the table header's rule id exists to give. The
//      exact pattern BYTES are copied out of the pinned `tokenizer.json` into the table, which also
//      removes the whole class of transcription error: nothing here retypes a regex.
//
// RUN OFFLINE, NEVER AT RUNTIME, and the pin is asserted before the file is read as structure.
//
// Table layout ("BPEC" v1, little-endian) — mirrored in tools/bpec-wasm/src/lib.rs:
//   0   magic "BPEC" 4 B | 4 version u8 | 5 ruleId u8 | 6 flags u8 | 7 rsv u8
//   8   unkId u32 (0xFFFFFFFF absent) | 12 charCount u32 | 16 mergeCount u32 | 20 preBytes u32
//   24  byteIds[256] u32 -> 1024 B
//   ..  pre-tokenizer program: preBytes bytes, 4-byte aligned (0 for rules that have none)
//   ..  chars:  charCount  x { u32 codepoint, u32 id }                    sorted by codepoint
//   ..  merges: mergeCount x { u64 (left<<32|right), u32 rank, u32 newId } sorted by key
//
// `preBytes` occupies the u32 that B-L1 wrote as a reserved zero, so GEMMA'S ALREADY-PACKED TABLE
// IS VALID UNDER THIS LAYOUT UNCHANGED — the extension cost no re-pack and no format version.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { createHash } from "node:crypto"
import { zstdCompressSync, zstdDecompressSync } from "node:zlib"
import path from "node:path"

/** Rule name -> the byte the engine checks in the table header. Engine: `RULE_HF_BPE_BYTELEVEL = 2`. */
const RULE_IDS = { "hf-bpe-bytelevel-r1": 2 }
/** `SplitDelimiterBehavior`. Only `Isolated` is implemented; anything else is a different rule. */
const BEHAVIORS = { Isolated: 1 }
const FLAG_BYTE_FALLBACK = 1
const FLAG_FUSE_UNK = 2
const FLAG_BYTELEVEL_INIT = 4

function fail(message) {
    console.error(`pack-hf-bpe-bytelevel: ${message}`)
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
const raw = readFileSync(SRC)
const srcSha = createHash("sha256").update(raw).digest("hex")
if (raw.length !== EXPECT_BYTES || srcSha !== EXPECT_SHA) {
    fail(`source pin mismatch: expected ${EXPECT_BYTES} bytes/${EXPECT_SHA}, got ${raw.length} bytes/${srcSha}`)
}

const j = JSON.parse(raw.toString("utf8"))
const m = j.model
if (m?.type !== "BPE") fail(`unexpected model.type ${m?.type}`)

// --- rule-shape assertions ---------------------------------------------------------------------
// `hf-bpe-bytelevel` is defined by these facts together. A vocabulary violating any of them is NOT
// this rule however well it parses, and asserting here keeps a silently-wrong table from ever
// reaching a digest. Each rejection names the landing that owns the feature, so a future packer run
// against GLM or a byte-fallback model fails with a direction rather than a puzzle.
if (m.dropout != null) fail("dropout is not supported by this rule")
if (m.ignore_merges) fail("ignore_merges (GLM's whole-pre-token lookup) lands at B-L3, not here")
if (m.byte_fallback) fail("byte_fallback is an hf-bpe-spm feature; ByteLevel init cannot miss")
if (m.unk_token != null) fail(`unk_token ${JSON.stringify(m.unk_token)}: ByteLevel init has no unknown`)
if (m.continuing_subword_prefix) fail("continuing_subword_prefix is not supported by this rule")
if (m.end_of_word_suffix) fail("end_of_word_suffix is not supported by this rule")

// The normalizer must be a genuine no-op: absent, or a Sequence with nothing in it. A normalizer
// that DID something would change the bytes the split chain sees, so accepting one silently is the
// difference between this rule and another.
const n = j.normalizer
const normalizerIsNoop = n == null || (n.type === "Sequence" && Array.isArray(n.normalizers) && n.normalizers.length === 0)
if (!normalizerIsNoop) fail(`hf-bpe-bytelevel requires a no-op normalizer; found ${JSON.stringify(n?.type)}`)

// --- pre-tokenizer chain -----------------------------------------------------------------------
// Shape: Sequence[ Split(Regex, Isolated) x N, ByteLevel(use_regex:false, add_prefix_space:false) ].
// The ByteLevel step must be LAST and must not split: `use_regex:true` would add a pre-tokenization
// pass this engine does not implement, and `add_prefix_space:true` would insert a byte that is not
// in the body.
const pt = j.pre_tokenizer
if (pt?.type !== "Sequence" || !Array.isArray(pt.pretokenizers)) {
    fail(`hf-bpe-bytelevel requires a Sequence pre-tokenizer; found ${JSON.stringify(pt?.type)}`)
}
const chain = pt.pretokenizers
const tail = chain[chain.length - 1]
if (tail?.type !== "ByteLevel") fail("the pre-tokenizer Sequence must END with a ByteLevel step")
if (tail.use_regex !== false) fail("ByteLevel(use_regex:true) adds a split pass this rule does not implement")
if (tail.add_prefix_space !== false) fail("ByteLevel(add_prefix_space:true) inserts a byte not in the body")

const steps = []
for (const step of chain.slice(0, -1)) {
    if (step.type !== "Split") fail(`unsupported pre-tokenizer component ${JSON.stringify(step.type)}`)
    const pattern = step.pattern?.Regex
    if (typeof pattern !== "string") {
        fail(`Split pattern must be {Regex}; found ${JSON.stringify(Object.keys(step.pattern ?? {}))}`)
    }
    const behavior = BEHAVIORS[step.behavior]
    if (behavior === undefined) fail(`unsupported Split behavior ${JSON.stringify(step.behavior)}`)
    if (step.invert) fail("inverted Split is not implemented by this rule")
    steps.push({ pattern, behavior, bytes: Buffer.from(pattern, "utf8") })
}
if (steps.length === 0) fail("hf-bpe-bytelevel requires at least one Split step before ByteLevel")

// --- the ByteLevel alphabet --------------------------------------------------------------------
// HuggingFace `bytes_char()`: the printable Latin-1 runs map to themselves, and the remaining 68
// bytes map to U+0100 upward in ascending byte order. Transcribed here and then CHECKED against the
// vocabulary rather than trusted — see the set equality below.
function bytesChar() {
    const bs = []
    for (let b = 0x21; b <= 0x7e; b++) bs.push(b)
    for (let b = 0xa1; b <= 0xac; b++) bs.push(b)
    for (let b = 0xae; b <= 0xff; b++) bs.push(b)
    const cs = bs.slice()
    let extra = 0
    for (let b = 0; b <= 0xff; b++) {
        if (!bs.includes(b)) {
            bs.push(b)
            cs.push(256 + extra)
            extra += 1
        }
    }
    const map = new Array(256)
    for (let i = 0; i < bs.length; i++) map[bs[i]] = String.fromCodePoint(cs[i])
    return map
}
const alphabet = bytesChar()
if (new Set(alphabet).size !== 256) fail("bytes_char() did not produce 256 distinct characters")

const vocab = m.vocab
// THE TRANSCRIPTION CHECK. Every ByteLevel alphabet character must be a single-scalar vocabulary
// entry, and the vocabulary's single-scalar entries must be EXACTLY that alphabet. A mis-transcribed
// range would almost certainly break this equality, and a vocabulary that is not ByteLevel-initialised
// would break it outright — so one assertion covers both a coding error here and a wrong asset.
const singleScalar = new Set()
for (const tok of Object.keys(vocab)) if (Array.from(tok).length === 1) singleScalar.add(tok)
const byteIds = new Uint32Array(256).fill(0xffffffff)
for (let b = 0; b < 256; b++) {
    const ch = alphabet[b]
    const id = vocab[ch]
    if (id === undefined) fail(`ByteLevel alphabet character U+${ch.codePointAt(0).toString(16)} (byte ${b}) is absent from the vocabulary`)
    byteIds[b] = id
}
if (singleScalar.size !== 256) {
    fail(`expected exactly 256 single-scalar vocabulary entries (the ByteLevel alphabet); found ${singleScalar.size}`)
}
for (const ch of singleScalar) {
    if (!alphabet.includes(ch)) fail(`single-scalar vocabulary entry ${JSON.stringify(ch)} is not in the ByteLevel alphabet`)
}

// --- merges --------------------------------------------------------------------------------------
// Two serialized forms exist and both are handled, because B-L3's GLM uses the other one: DeepSeek
// writes `"left right"` (one space, and no ByteLevel token can contain a literal space because byte
// 0x20 encodes to U+0120), GLM writes `["left","right"]`. Resolution is offline, so THE RUNTIME
// NEVER SEES A VOCABULARY STRING.
const merges = m.merges
if (!Array.isArray(merges)) fail("model.merges must be an array")
const pairArray = Array.isArray(merges[0])
if (!pairArray && typeof merges[0] !== "string") fail(`unrecognised merge form ${typeof merges[0]}`)

const entries = []
let unresolved = 0
for (let rank = 0; rank < merges.length; rank++) {
    let l
    let r
    if (pairArray) {
        const pair = merges[rank]
        if (!Array.isArray(pair) || pair.length !== 2) fail(`merge ${rank} is not a 2-element pair`)
        ;[l, r] = pair
    } else {
        const s = merges[rank]
        const at = s.indexOf(" ")
        // Exactly one space, asserted rather than assumed: a token carrying a literal space would
        // make this split ambiguous and would silently mint wrong pairs.
        if (at === -1 || s.indexOf(" ", at + 1) !== -1) fail(`merge ${rank} is not a single-space pair: ${JSON.stringify(s)}`)
        l = s.slice(0, at)
        r = s.slice(at + 1)
    }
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
    if (entries[i][0] === entries[i - 1][0]) fail("duplicate merge key — rule ambiguity")
}

// --- the pre-tokenizer program -------------------------------------------------------------------
//   0  u32 stepCount
//   4  stepCount x { u32 patternLen, u8 behavior, u8 invert, u16 rsv }
//   ..  pattern bytes, concatenated in step order, zero-padded to a 4-byte boundary
const patternTotal = steps.reduce((acc, s) => acc + s.bytes.length, 0)
const preUnpadded = 4 + steps.length * 8 + patternTotal
const preBytes = (preUnpadded + 3) & ~3
const pre = Buffer.alloc(preBytes)
pre.writeUInt32LE(steps.length, 0)
let po = 4 + steps.length * 8
for (let i = 0; i < steps.length; i++) {
    const at = 4 + i * 8
    pre.writeUInt32LE(steps[i].bytes.length, at)
    pre.writeUInt8(steps[i].behavior, at + 4)
    pre.writeUInt8(0, at + 5)
    pre.writeUInt16LE(0, at + 6)
    steps[i].bytes.copy(pre, po)
    po += steps[i].bytes.length
}
if (po !== preUnpadded) fail("pre-tokenizer program arithmetic mismatch")

// --- emit ------------------------------------------------------------------------------------------
const HEAD = 24 + 1024
const CHARS = 0 // ByteLevel initialisation needs no character table.
const MERGES = entries.length * 16
const table = Buffer.alloc(HEAD + preBytes + CHARS + MERGES)
table.write("BPEC", 0, "ascii")
table.writeUInt8(1, 4)
table.writeUInt8(ruleByte, 5)
table.writeUInt8(FLAG_BYTELEVEL_INIT, 6)
table.writeUInt8(0, 7)
table.writeUInt32LE(0xffffffff, 8)
table.writeUInt32LE(0, 12)
table.writeUInt32LE(entries.length, 16)
table.writeUInt32LE(preBytes, 20)
for (let b = 0; b < 256; b++) table.writeUInt32LE(byteIds[b], 24 + b * 4)
pre.copy(table, HEAD)
let o = HEAD + preBytes
for (const [key, rank, nid] of entries) {
    table.writeBigUInt64LE(key, o)
    table.writeUInt32LE(rank, o + 8)
    table.writeUInt32LE(nid, o + 12)
    o += 16
}
if (o !== table.length) fail("layout arithmetic mismatch")
if ((FLAG_BYTELEVEL_INIT & (FLAG_BYTE_FALLBACK | FLAG_FUSE_UNK)) !== 0) fail("flag bits collide")

const frame = zstdCompressSync(table, { params: { 100: 19 } }) // 100 = ZSTD_c_compressionLevel
const container = Buffer.alloc(4 + frame.length)
container.writeUInt32LE(table.length, 0)
frame.copy(container, 4)

// ROUND-TRIP BEFORE PUBLISHING — a container this host can write but not read is far cheaper to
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
            vocabSize: Object.keys(vocab).length,
            mergeForm: pairArray ? "pair-array" : "space-string",
            mergeCountDeclared: merges.length,
            mergeCountPacked: entries.length,
            mergesUnresolved: unresolved,
            byteLevelAlphabetResolved: 256,
            preTokenizer: {
                steps: steps.map((s) => ({ behavior: s.behavior, patternBytes: s.bytes.length })),
                programBytes: preBytes,
            },
            table: {
                bytes: table.length,
                sha256: createHash("sha256").update(table).digest("hex"),
                breakdown: { header: HEAD, preTokenizer: preBytes, chars: CHARS, merges: MERGES },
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
