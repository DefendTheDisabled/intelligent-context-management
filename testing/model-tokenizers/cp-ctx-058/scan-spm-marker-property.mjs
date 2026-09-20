// CP-ctx-058 Phase B, B-L3 item 0e — is an SPM-style vocabulary CHUNKABLE at word seams?
//
// WHY THIS QUESTION EXISTS
//
// §7.77 measured rule `hf-bpe-spm` (Gemma-4) at a 102–110 MiB transient peak on a 2.35 MiB
// production-scale body — ~43x the body — because the normalizer removes every space, so the whole
// body is ONE BPE word and the merge workspace scales with it. The recycle returns that memory, but
// it is reached. Three remedies were measured and none taken (accept; shrink the heap entry; cap the
// body). This script tests a FOURTH that would retire the peak instead of bounding it.
//
// THE PROPERTY, AND WHY IT WOULD BE SUFFICIENT
//
// A SentencePiece-style vocabulary trained with split-by-whitespace should contain no piece with an
// INTERIOR word marker. If no vocabulary entry contains U+2581 preceded by a non-U+2581 character,
// then no merge output can span a word seam — every merged symbol is itself a vocabulary entry, so a
// symbol spanning the seam would have to contain that forbidden shape. Merges within one chunk then
// never interact with another chunk, the same set of merges fires in the same relative order, and
// whole-string BPE decomposes EXACTLY into per-chunk BPE. A chunk is a maximal run of U+2581 plus the
// non-marker characters up to the next marker; the workspace would be bounded by the longest word
// rather than by the body.
//
// MEASURED RESULT FOR THE PINNED GEMMA-4 VOCABULARY (`c7f6f2f`, 32,169,626 B): the property FAILS,
// by exactly one entry out of 262,168 — `">\u2581</"`, reachable through exactly one of 514,906
// merges (`">"` + `"\u2581</"`). So the general chunk rule is NOT sound for this vocabulary and no
// engine change was made. See plan §7.78 for the disposition and for the narrower variant the single
// violation admits.
//
// WHAT THIS SCRIPT CHECKS, AND WHY THREE CHECKS RATHER THAN ONE
//
//   1. INTERIOR MARKER over every vocabulary entry and added token — the property as stated.
//   2. THE MARKER IS A SINGLE-CHARACTER ENTRY. Check 1 reads STRING surfaces. If U+2581 were absent
//      from the vocabulary it would be byte-fallback-expanded, a chunk would begin with the byte
//      token `<0xE2>` rather than the marker, and a merge joining `abc` + `<0xE2>` would carry no
//      literal marker for check 1 to see. This check closes that hole rather than assuming it shut.
//   3. SEAM MERGES stated directly on the merge list — no merge whose left surface ends in a
//      non-marker joins a right surface beginning with the marker. This is the operative condition;
//      check 1 is its vocabulary-wide superset. Agreement between them is corroboration, and a
//      disagreement would mean one of the two is misreading the file.
//
// Every check is calibrated before it runs — a planted positive must be found and known negatives
// must not be. A scan that reports "clean" from its own defect and a scan that reports "clean" from
// the data are indistinguishable from the result alone.
//
// Usage: node scan-spm-marker-property.mjs <tokenizer.json> [label]
//        (Node needs headroom for a 32 MB document: --max-old-space-size=6144)

import { readFileSync } from "node:fs"

const MARK = "\u2581"

/** Index of the first marker preceded by a non-marker, or -1. */
function interiorMarkerAt(s) {
    for (let i = 1; i < s.length; i++) {
        if (s[i] === MARK && s[i - 1] !== MARK) return i
    }
    return -1
}

/** Does this merge join a left surface ending in a non-marker to a right surface starting with one? */
function isSeamMerge(l, r) {
    return r.startsWith(MARK) && l.length > 0 && !l.endsWith(MARK)
}

// ---- Calibration, asserted before the scan rather than eyeballed after ------------------------
const CAL = [
    ["a\u2581b", true, "interior marker after a letter"],
    ["\u2581\u2581a", false, "marker run at the head"],
    ["\u2581a", false, "single leading marker"],
    ["\u2581", false, "the marker alone"],
    ["abc", false, "no marker at all"],
    ["\u2581ab\u2581", true, "trailing marker after letters"],
    ["a\u2581\u2581b", true, "interior marker run"],
]
let calFail = 0
for (const [s, want, why] of CAL) {
    const got = interiorMarkerAt(s) >= 0
    if (got !== want) {
        console.log(`CALIBRATION FAIL: ${JSON.stringify(s)} -> ${got}, want ${want} (${why})`)
        calFail++
    }
}
const SEAM_CAL = [
    ["ab", `${MARK}cd`, true, "planted seam"],
    [`ab${MARK}`, `${MARK}cd`, false, "left already ends in a marker"],
    ["ab", "cd", false, "right does not start with a marker"],
]
for (const [l, r, want, why] of SEAM_CAL) {
    if (isSeamMerge(l, r) !== want) {
        console.log(`CALIBRATION FAIL (seam): ${JSON.stringify([l, r])} want ${want} (${why})`)
        calFail++
    }
}
console.log(`calibration: ${CAL.length + SEAM_CAL.length - calFail}/${CAL.length + SEAM_CAL.length} cases correct`)
if (calFail > 0) process.exit(2)

// ---- The scan ---------------------------------------------------------------------------------
const path = process.argv[2]
if (!path) {
    console.error("usage: node scan-spm-marker-property.mjs <tokenizer.json> [label]")
    process.exit(2)
}
const label = process.argv[3] ?? path
const raw = JSON.parse(readFileSync(path, "utf8"))
const vocab = raw.model.vocab
const merges = raw.model.merges ?? []
const added = raw.added_tokens ?? []

const vocabEntries = Array.isArray(vocab) ? vocab.map((e) => e[0]) : Object.keys(vocab)
const all = [...vocabEntries, ...added.map((t) => t.content)]

const violations = []
for (const s of all) {
    const at = interiorMarkerAt(s)
    if (at >= 0) violations.push({ s, at })
}

function pair(m) {
    if (Array.isArray(m)) return m
    const i = m.indexOf(" ")
    return [m.slice(0, i), m.slice(i + 1)]
}
const seams = []
for (const m of merges) {
    const [l, r] = pair(m)
    if (isSeamMerge(l, r)) seams.push([l, r])
}

const markerInVocab = Array.isArray(vocab)
    ? vocab.some((e) => e[0] === MARK)
    : Object.prototype.hasOwnProperty.call(vocab, MARK)

console.log(`\n=== ${label} ===`)
console.log(`vocab ${vocabEntries.length} + added ${added.length} = ${all.length} entries; merges ${merges.length}`)
console.log(`(1) interior-marker entries : ${violations.length}`)
for (const v of violations.slice(0, 40)) console.log(`      ${JSON.stringify(v.s)} (marker at ${v.at})`)
if (violations.length > 40) console.log(`      ... ${violations.length - 40} more`)
console.log(`(2) U+2581 is a single-character entry : ${markerInVocab}`)
console.log(`(3) seam merges : ${seams.length}`)
for (const [l, r] of seams.slice(0, 40)) console.log(`      ${JSON.stringify(l)} + ${JSON.stringify(r)}`)
if (seams.length > 40) console.log(`      ... ${seams.length - 40} more`)

const chunkable = violations.length === 0 && seams.length === 0 && markerInVocab
console.log(`\nCHUNKABLE: ${chunkable}`)
process.exit(chunkable ? 0 : 1)
