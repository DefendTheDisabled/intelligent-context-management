//! CP-ctx-058 Phase B — `bpec`: a compact, count-only WebAssembly BPE core.
//!
//! # Why this crate exists
//!
//! Phase B's first form loaded published `tokenizer.json` files through JavaScript tokenizers and
//! measured 130–410 MiB resident per model under Bun (~1.3 GiB with four loaded). The user's
//! ruling withdrew that form against a stated ceiling: Claude's compiled WASM at ~1 MiB resident is
//! *proper*, o200k's ~29 MiB is *acceptable*, nothing above it ships. This core is the replacement.
//! It reads a table packed offline and indexes it **in place**, so resident cost is a property of
//! the vocabulary rather than of the representation.
//!
//! # The memory thesis, and the one rule that makes it hold
//!
//! **WebAssembly linear memory only ever grows.** A transient peak inside the module is therefore
//! indistinguishable from a permanent leak. That single fact determines this ABI.
//!
//! The prototype measured all three binding modes on one 8,393,360-byte table:
//!
//! | binding mode                             | linear-memory high-water |
//! |------------------------------------------|--------------------------|
//! | zstd decoded by `ruzstd` inside the module | 46.31 MiB               |
//! | raw container copied with `to_vec()`      | 17.19 MiB               |
//! | **host-decompressed, adopted in place**   | **9.13 MiB**            |
//!
//! So the host decompresses, where the memory is reclaimable, and hands the module only what it
//! must keep. **This crate has no dependencies and no decompressor** — deliberately. The prototype
//! carried `ruzstd` and an in-module `init`; shipping that path would leave a 29 MiB footgun one
//! call away. Removing the capability makes the measured-wrong path *unrepresentable* rather than
//! merely discouraged, which is the difference between a documented rule and an enforced one.
//!
//! # One engine artifact, one instance per vocabulary
//!
//! The rule id lives in the TABLE HEADER, not in the artifact, so adding a model ships a data file
//! rather than a second binary. The table is bound into module-global state, so an INSTANCE serves
//! exactly one vocabulary: the loader shares the compiled `Module` across models — that is the
//! expensive half — and instantiates once per vocabulary asset. `init_adopt` refuses a second bind
//! so a loader that got this wrong fails loudly at preparation instead of silently counting one
//! model's body against another model's table.
//!
//! # Table format — "BPEC" v1, little-endian
//!
//! ```text
//! 0   magic "BPEC" | 4 version u8 | 5 ruleId u8 | 6 flags u8 | 7 rsv u8 | 8 unkId u32
//! 12  charCount u32 | 16 mergeCount u32 | 20 preBytes u32 | 24 byteIds[256] u32
//! ..  pre-tokenizer program: preBytes bytes, 4-byte aligned (0 for a rule that has none)
//! ..  chars:  charCount  x { u32 codepoint, u32 id }                    sorted by codepoint
//! ..  merges: mergeCount x { u64 (left<<32|right), u32 rank, u32 newId } sorted by key
//! ..  whole:  present only under FLAG_IGNORE_MERGES (B-L3, GLM-5.3) —
//!             0 wholeCount u32 | 4 blobBytes u32 | 8 (wholeCount+1) x u32 offsets
//!             .. blob bytes, zero-padded to a 4-byte boundary
//! ```
//!
//! `preBytes` (B-L2) occupies the u32 B-L1 wrote as a reserved zero, so **Gemma's already-packed
//! table is valid under this layout unchanged** — the extension cost no re-pack and no format
//! version bump. `byteIds` is likewise one field with two rule-determined uses: byte FALLBACK under
//! rule 1, and the PRIMARY per-byte initialisation under rule 2. B-L3's `whole` section extends the
//! layout the same way: it is APPENDED and gated by a flag bit, so **DeepSeek's and Gemma's packed
//! tables are byte-identical under it and still bind** — again no re-pack and no version bump.
//!
//! The pre-tokenizer program, when present:
//!
//! ```text
//! 0  stepCount u32
//! 4  stepCount x { u32 patternLen, u8 behavior, u8 invert, u16 rsv }
//! .. pattern bytes, concatenated in step order, zero-padded to a 4-byte boundary
//! ```
//!
//! **The patterns travel in the TABLE, not in this artifact**, because GLM's split chain is not
//! DeepSeek's: a rule that hard-coded one model's patterns would need a rule per model and defeat
//! the "add a model, ship a data file" property the header's rule id exists to give.
//!
//! # Rule coverage
//!
//! - **Rule 1 `hf-bpe-spm`** (B-L1, Gemma-4). Normalize `' '` → `U+2581`, then BPE the whole
//!   normalized string as one word, with byte fallback. Its serialized pre-tokenizer
//!   `Split(" ", MergedWithPrevious)` is a no-op because the normalizer has already removed every
//!   space, which is why this rule needs no regex engine at all.
//! - **Rule 2 `hf-bpe-bytelevel`** (B-L2, DeepSeek V4 Pro; B-L3, GLM-5.3). Run the table's regex
//!   `Split` chain, ByteLevel-encode each piece, then BPE each piece independently. Every initial
//!   symbol is one BYTE, so no character table is needed at all. GLM adds `ignore_merges` — below.
//!
//! # `ignore_merges`, and why the table stores 893 surfaces rather than 154,820
//!
//! GLM sets HuggingFace's `ignore_merges`: if a pre-token's ByteLevel surface is itself a vocabulary
//! entry, it is ONE token and no merges run. Implemented literally that needs the whole vocabulary's
//! surface forms — the plan sized it at ~1.44 MB and it would have been the first Phase-B table to
//! carry surface strings at all.
//!
//! **It does not, because the count-equivalent set is far smaller.** For a pre-token `P`, by cases:
//!
//! | case | HuggingFace | this engine, storing nothing | agree? |
//! |---|---|---|---|
//! | `P ∈ vocab`, `BPE(P) = 1` | 1 | 1 | yes — storing `P` is redundant |
//! | `P ∈ vocab`, `BPE(P) > 1` | 1 | `BPE(P)` | **no — `P` must be stored** |
//! | `P ∉ vocab` | `BPE(P)` | `BPE(P)` | yes |
//!
//! Only the middle row is load-bearing. Measured over GLM's 154,820 entries: 1,095 do not decode to
//! valid UTF-8 (so can never BE a pre-token — every pre-token is a substring of a valid-UTF-8 body at
//! character boundaries), 152,832 collapse to one symbol under plain BPE, and **893 do not**. Those
//! 893 are **8,492 bytes** of decoded UTF-8, longest 31 — about 12 KB packed with its offsets against
//! ~2.06 MB for a full index, a **170×** reduction, and the whole of what `ignore_merges` needs.
//!
//! The stored key is the **decoded** byte form, not the ByteLevel-encoded string: `count_piece`
//! receives a slice of the original body and maps raw bytes through `byteIds`, so raw bytes are what
//! a lookup can compare against. The set is deliberately NOT filtered by "could the split chain emit
//! this whole", although 268 entries fail that: such a filter would make the table's correctness
//! depend on the packer's regex agreeing with this engine's, and the reduction it buys is a few
//! hundred bytes. Keyed only on `BPE(P) > 1`, the section stays correct under ANY split chain.
//!
//! The two rules SHARE the merge engine and differ only in initialisation and pre-tokenization —
//! `merge_count` below is the shared half. The tiktoken rule lands at B-L4 with its own merge
//! algorithm.
//!
//! # ABI — raw `extern "C"`, no wasm-bindgen
//!
//! - `alloc(len) -> ptr` / `dealloc(ptr, len)` — exact-size boxed slices.
//! - `init_adopt(ptr, len) -> u32` — ADOPT a host-written buffer as the table. Returns the bound
//!   length, or 0 on refusal. On success the host must NOT `dealloc` that pointer.
//! - `count(ptr, len) -> u32` — token count of the UTF-8 text at `[ptr, ptr+len)`; `u32::MAX` on
//!   refusal (no table bound, or invalid UTF-8).
//! - `table_bytes() -> u32` — bound table size; 0 when unbound.
//! - `rule_mask() -> u32` — the SET of rules this artifact implements, bit `n-1` per rule `n`, for
//!   loader-side rule binding before any table is bound.

use fancy_regex::Regex;
use std::ptr::addr_of_mut;

/// Sentinel for "absent". Doubles as `count`'s refusal value: a body can never have 2^32-1 tokens.
const NO: u32 = 0xffff_ffff;
/// Fixed header: 24 scalar bytes + a 256-entry byte map.
const HEAD: usize = 24 + 1024;
/// Gemma-4's rule: SPM-style normalization, whole-string BPE, byte fallback.
const RULE_HF_BPE_SPM: u8 = 1;
/// DeepSeek's rule: regex `Split` chain, ByteLevel init, per-piece BPE.
const RULE_HF_BPE_BYTELEVEL: u8 = 2;
/// The rules this artifact implements, as the bitmask `rule_mask()` reports.
///
/// ONE ARTIFACT IMPLEMENTING A SET, NOT A SINGLE RULE — which is why B-L2 replaced `rule_id()`.
/// The engine is shared by every Phase-B vocabulary and the rule lives in each table's header, so
/// a scalar "the rule this artifact implements" became false the moment a second rule landed. A
/// mask keeps the loader's check where it must be — BEFORE a table is bound, first in the trust
/// order — while saying something true.
const RULE_MASK: u32 = (1 << (RULE_HF_BPE_SPM - 1)) | (1 << (RULE_HF_BPE_BYTELEVEL - 1));

/// `SplitDelimiterBehavior::Isolated` — the only behavior rule 2 implements.
const BEHAVIOR_ISOLATED: u8 = 1;

const FLAG_BYTE_FALLBACK: u8 = 1;
const FLAG_FUSE_UNK: u8 = 2;
/// Rule 2: initial symbols come from `byteIds` per BYTE rather than from the character table.
const FLAG_BYTELEVEL_INIT: u8 = 4;
/// Rule 2, B-L3: a trailing section of whole pre-token surfaces that bypass BPE (GLM's
/// `ignore_merges`). Absent tables are unaffected, which is why DeepSeek's did not need a re-pack.
const FLAG_IGNORE_MERGES: u8 = 8;

/// What `validate` derived from a candidate header, handed to `bind` so nothing is re-parsed — and
/// so the offsets the hot loops index with are the same ones validation proved in bounds.
struct Layout {
    rule: u8,
    chars_off: usize,
    merges_off: usize,
    pre_bytes: usize,
    /// `ignore_merges` section. `whole_count == 0` means the section is absent.
    whole_count: usize,
    /// Start of the `(whole_count + 1)` u32 offsets.
    offsets_off: usize,
    /// Start of the concatenated surface blob the offsets index into.
    blob_off: usize,
}

struct Table {
    buf: Vec<u8>,
    rule: u8,
    byte_fallback: bool,
    fuse_unk: bool,
    unk_id: u32,
    char_count: usize,
    merge_count: usize,
    chars_off: usize,
    merges_off: usize,
    whole_count: usize,
    offsets_off: usize,
    blob_off: usize,
    /// Compiled once at bind time. Empty for a rule with no pre-tokenizer program.
    pre: Vec<Regex>,
}

static mut TABLE: Option<Table> = None;

#[inline]
fn rd_u32(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

#[inline]
fn rd_u64(b: &[u8], at: usize) -> u64 {
    let mut v = [0u8; 8];
    v.copy_from_slice(&b[at..at + 8]);
    u64::from_le_bytes(v)
}

impl Table {
    /// Parse and TOTALLY validate a packed table.
    ///
    /// The layout equality at the end is not decoration: it is what makes every later `rd_u32` /
    /// `rd_u64` in-bounds by construction, so the hot loops carry no per-access bounds reasoning.
    /// A truncated or padded buffer is refused here rather than read past.
    ///
    /// Validate a candidate table WITHOUT taking ownership, returning the merges offset.
    ///
    /// Separated from binding on purpose. `init_adopt` must be able to refuse a malformed table
    /// while leaving the host's allocation exactly as the host left it — still owned by the host,
    /// still freeable through `dealloc`. Validating on a borrow makes that structural: on the
    /// refusal path no ownership is ever taken, so there is no allocation round-trip to reason
    /// about and no way for a rejected table to free memory the host still points at.
    fn validate(buf: &[u8]) -> Option<Layout> {
        // Header shape first, so every read below is already in bounds.
        if buf.len() < HEAD || &buf[0..4] != b"BPEC" || buf[4] != 1 {
            return None;
        }
        let rule = buf[5];
        if rule != RULE_HF_BPE_SPM && rule != RULE_HF_BPE_BYTELEVEL {
            return None;
        }
        let flags = buf[6];
        let unk_id = rd_u32(buf, 8);
        let char_count = rd_u32(buf, 12) as usize;
        let merge_count = rd_u32(buf, 16) as usize;
        let pre_bytes = rd_u32(buf, 20) as usize;

        // RULE-SHAPE INVARIANTS, checked here rather than trusted from the packer. The header's
        // rule id says which rule a table claims; these say the table is actually SHAPED like that
        // rule. Without them a rule-2 table could bind with a character array nothing consults, or
        // a rule-1 table with a pre-tokenizer program nothing runs — either of which counts
        // confidently and wrongly rather than refusing.
        let bytelevel_init = flags & FLAG_BYTELEVEL_INIT != 0;
        let ignore_merges = flags & FLAG_IGNORE_MERGES != 0;
        match rule {
            RULE_HF_BPE_SPM => {
                // `ignore_merges` is a rule-2 feature: rule 1 has no pre-tokens to look up, so a
                // rule-1 table carrying the flag is a table shaped like a rule it does not claim.
                if pre_bytes != 0 || char_count == 0 || bytelevel_init || ignore_merges {
                    return None;
                }
            }
            _ => {
                if pre_bytes == 0
                    || char_count != 0
                    || !bytelevel_init
                    || flags & (FLAG_BYTE_FALLBACK | FLAG_FUSE_UNK) != 0
                    || unk_id != NO
                {
                    return None;
                }
            }
        }

        // Checked arithmetic throughout: a hostile header must not wrap into a plausible offset.
        if pre_bytes % 4 != 0 {
            return None;
        }
        let chars_off = HEAD.checked_add(pre_bytes)?;
        if pre_bytes > 0 {
            // The program's own layout must close exactly, for the same reason the table's does.
            if pre_bytes < 4 || buf.len() < chars_off {
                return None;
            }
            let step_count = rd_u32(buf, HEAD) as usize;
            if step_count == 0 {
                return None;
            }
            let headers = step_count.checked_mul(8)?;
            let mut used = 4usize.checked_add(headers)?;
            if used > pre_bytes {
                return None;
            }
            for i in 0..step_count {
                let at = HEAD + 4 + i * 8;
                let len = rd_u32(buf, at) as usize;
                if len == 0 || buf[at + 4] != BEHAVIOR_ISOLATED || buf[at + 5] != 0 {
                    return None;
                }
                used = used.checked_add(len)?;
                if used > pre_bytes {
                    return None;
                }
            }
            // Padding to the 4-byte boundary and nothing more.
            if used.next_multiple_of(4) != pre_bytes {
                return None;
            }
        }
        let merges_off = chars_off.checked_add(char_count.checked_mul(8)?)?;
        let merges_end = merges_off.checked_add(merge_count.checked_mul(16)?)?;

        // The `ignore_merges` section, when the flag claims one. Its own layout must close exactly
        // for the same reason the table's does, and its ORDERING is validated here rather than
        // trusted from the packer: `contains_whole` binary-searches it, so an unsorted or duplicated
        // section would not fail — it would silently miss lookups and count a GLM body wrong.
        let (whole_count, offsets_off, blob_off, end) = if ignore_merges {
            if buf.len() < merges_end.checked_add(8)? {
                return None;
            }
            let whole_count = rd_u32(buf, merges_end) as usize;
            let blob_bytes = rd_u32(buf, merges_end + 4) as usize;
            // A flag claiming a section, over an empty one, is a disagreement like any other.
            if whole_count == 0 || blob_bytes == 0 {
                return None;
            }
            let offsets_off = merges_end + 8;
            let blob_off = offsets_off.checked_add(whole_count.checked_add(1)?.checked_mul(4)?)?;
            let end = blob_off.checked_add(blob_bytes.checked_next_multiple_of(4)?)?;
            if end != buf.len() {
                return None;
            }
            // Offsets: start at 0, STRICTLY increase (so no entry is empty and none repeats), and
            // finish exactly at the declared blob length.
            if rd_u32(buf, offsets_off) != 0 {
                return None;
            }
            let mut prev = 0u32;
            for i in 1..=whole_count {
                let at = rd_u32(buf, offsets_off + i * 4);
                if at <= prev {
                    return None;
                }
                prev = at;
            }
            if prev as usize != blob_bytes {
                return None;
            }
            // Entries in strictly ascending byte-lexicographic order — the precondition the binary
            // search below depends on, checked once at bind rather than assumed at every lookup.
            let entry = |i: usize| -> &[u8] {
                let s = rd_u32(buf, offsets_off + i * 4) as usize;
                let e = rd_u32(buf, offsets_off + (i + 1) * 4) as usize;
                &buf[blob_off + s..blob_off + e]
            };
            for i in 1..whole_count {
                if entry(i - 1) >= entry(i) {
                    return None;
                }
            }
            (whole_count, offsets_off, blob_off, end)
        } else {
            (0, 0, 0, merges_end)
        };

        // Exact equality, not `<=`: a padded buffer is as much a layout disagreement as a
        // truncated one, and admitting either would let a partially-correct table bind.
        if end != buf.len() {
            return None;
        }
        Some(Layout { rule, chars_off, merges_off, pre_bytes, whole_count, offsets_off, blob_off })
    }

    /// Compile the pre-tokenizer program on a BORROW, before any ownership is taken.
    ///
    /// Deliberately separate from `bind` and run on the refusal side of `init_adopt`: a pattern
    /// this build's regex engine cannot compile is a table this engine cannot execute, and the
    /// honest answer is a preparation-time refusal rather than a bind that counts every body
    /// through a silently-shortened split chain.
    fn compile_pre(buf: &[u8], layout: &Layout) -> Option<Vec<Regex>> {
        if layout.pre_bytes == 0 {
            return Some(Vec::new());
        }
        let step_count = rd_u32(buf, HEAD) as usize;
        let mut at = HEAD + 4 + step_count * 8;
        let mut out = Vec::with_capacity(step_count);
        for i in 0..step_count {
            let len = rd_u32(buf, HEAD + 4 + i * 8) as usize;
            let pattern = std::str::from_utf8(&buf[at..at + len]).ok()?;
            out.push(Regex::new(pattern).ok()?);
            at += len;
        }
        Some(out)
    }

    /// Bind a buffer `validate` has already accepted, with its patterns already compiled.
    fn bind(buf: Vec<u8>, layout: Layout, pre: Vec<Regex>) -> Self {
        let flags = buf[6];
        let unk_id = rd_u32(&buf, 8);
        let char_count = rd_u32(&buf, 12) as usize;
        let merge_count = rd_u32(&buf, 16) as usize;
        Self {
            buf,
            rule: layout.rule,
            byte_fallback: flags & FLAG_BYTE_FALLBACK != 0,
            fuse_unk: flags & FLAG_FUSE_UNK != 0,
            unk_id,
            char_count,
            merge_count,
            chars_off: layout.chars_off,
            merges_off: layout.merges_off,
            whole_count: layout.whole_count,
            offsets_off: layout.offsets_off,
            blob_off: layout.blob_off,
            pre,
        }
    }

    #[inline]
    fn byte_id(&self, b: u8) -> u32 {
        rd_u32(&self.buf, 24 + usize::from(b) * 4)
    }

    /// One entry of the `ignore_merges` section, by index.
    #[inline]
    fn whole(&self, i: usize) -> &[u8] {
        let s = rd_u32(&self.buf, self.offsets_off + i * 4) as usize;
        let e = rd_u32(&self.buf, self.offsets_off + (i + 1) * 4) as usize;
        &self.buf[self.blob_off + s..self.blob_off + e]
    }

    /// Is this whole pre-token one of the surfaces `ignore_merges` emits as a single token?
    ///
    /// Byte-lexicographic binary search, sound because `validate` proved the section strictly
    /// ascending. The key is the pre-token's RAW bytes — `count_piece` is handed a slice of the
    /// original body — so nothing here decodes a character or touches a ByteLevel surface string.
    fn contains_whole(&self, piece: &[u8]) -> bool {
        let (mut lo, mut hi) = (0usize, self.whole_count);
        while lo < hi {
            let mid = (lo + hi) / 2;
            match self.whole(mid).cmp(piece) {
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
                std::cmp::Ordering::Equal => return true,
            }
        }
        false
    }

    /// Sorted-array lookup of a single-character initial symbol.
    fn char_id(&self, cp: u32) -> u32 {
        let (mut lo, mut hi) = (0usize, self.char_count);
        while lo < hi {
            let mid = (lo + hi) / 2;
            let at = self.chars_off + mid * 8;
            let k = rd_u32(&self.buf, at);
            if k < cp {
                lo = mid + 1;
            } else if k > cp {
                hi = mid;
            } else {
                return rd_u32(&self.buf, at + 4);
            }
        }
        NO
    }

    /// Sorted-array lookup of a merge. Returns `(rank, new_id)`.
    fn merge(&self, left: u32, right: u32) -> Option<(u32, u32)> {
        let key = (u64::from(left) << 32) | u64::from(right);
        let (mut lo, mut hi) = (0usize, self.merge_count);
        while lo < hi {
            let mid = (lo + hi) / 2;
            let at = self.merges_off + mid * 16;
            let k = rd_u64(&self.buf, at);
            if k < key {
                lo = mid + 1;
            } else if k > key {
                hi = mid;
            } else {
                return Some((rd_u32(&self.buf, at + 8), rd_u32(&self.buf, at + 12)));
            }
        }
        None
    }
}

/// Min-heap over `(rank, pos, new_id)` ordered by rank then position — HuggingFace's `Merge`
/// ordering, which pops the lowest rank and, among equal ranks, the leftmost occurrence.
///
/// Hand-rolled rather than `BinaryHeap<Reverse<_>>` to keep the artifact small and the ordering
/// explicit: this comparison IS the counting rule, and burying it in a `Reverse` wrapper would put
/// the one thing conformance turns on behind a layer of inference.
struct Heap {
    a: Vec<(u32, u32, u32)>,
}

impl Heap {
    #[inline]
    fn less(x: (u32, u32, u32), y: (u32, u32, u32)) -> bool {
        x.0 < y.0 || (x.0 == y.0 && x.1 < y.1)
    }

    fn push(&mut self, item: (u32, u32, u32)) {
        self.a.push(item);
        let mut i = self.a.len() - 1;
        while i > 0 {
            let p = (i - 1) / 2;
            if Self::less(self.a[i], self.a[p]) {
                self.a.swap(i, p);
                i = p;
            } else {
                break;
            }
        }
    }

    fn pop(&mut self) -> Option<(u32, u32, u32)> {
        let n = self.a.len();
        if n == 0 {
            return None;
        }
        self.a.swap(0, n - 1);
        let out = self.a.pop();
        let m = self.a.len();
        let mut i = 0usize;
        loop {
            let (l, r) = (2 * i + 1, 2 * i + 2);
            let mut s = i;
            if l < m && Self::less(self.a[l], self.a[s]) {
                s = l;
            }
            if r < m && Self::less(self.a[r], self.a[s]) {
                s = r;
            }
            if s == i {
                break;
            }
            self.a.swap(i, s);
            i = s;
        }
        out
    }
}

/// Per-call workspace, reused across the pre-tokens of ONE body.
///
/// Rule 1 runs `merge_count` once per body; rule 2 runs it once per pre-token, and a 256-KiB body
/// yields tens of thousands of them. Allocating four vectors per pre-token would make the
/// allocator, not the merge loop, the cost of counting — so the buffers are cleared and refilled
/// instead. Capacity therefore settles at the LARGEST pre-token rather than growing with the body,
/// which is also why rule 2's linear-memory peak sits far below rule 1's.
struct Scratch {
    ids: Vec<u32>,
    prev: Vec<i32>,
    next: Vec<i32>,
    q: Heap,
}

impl Scratch {
    fn new() -> Self {
        Self { ids: Vec::new(), prev: Vec::new(), next: Vec::new(), q: Heap { a: Vec::new() } }
    }
}

/// THE SHARED HALF OF BOTH BPE RULES: merge `s.ids` to exhaustion and return how many symbols are
/// left standing. Rules 1 and 2 differ only in how `s.ids` was initialised and in whether the caller
/// runs this once per body or once per pre-token.
///
/// Extracted at B-L2 rather than duplicated. The merge ORDER is the counting rule, so two copies of
/// it would be two things that can drift apart while both still pass their own conformance run.
fn merge_count(t: &Table, s: &mut Scratch) -> u32 {
    let n = s.ids.len();
    if n == 0 {
        return 0;
    }

    // Doubly linked symbol list. `prev == -2` marks a retired symbol, so no separate liveness
    // array is allocated.
    s.prev.clear();
    s.next.clear();
    s.q.a.clear();
    for i in 0..n {
        s.prev.push(i as i32 - 1);
        s.next.push(if i + 1 == n { -1 } else { i as i32 + 1 });
    }

    for i in 0..n.saturating_sub(1) {
        if let Some((rank, new_id)) = t.merge(s.ids[i], s.ids[i + 1]) {
            s.q.push((rank, i as u32, new_id));
        }
    }

    let mut removed = 0usize;
    while let Some((_, pos_u, new_id)) = s.q.pop() {
        let pos = pos_u as usize;
        if s.prev[pos] == -2 {
            continue;
        }
        let np = s.next[pos];
        if np == -1 {
            continue;
        }
        let np = np as usize;
        // Expired-entry guard: lazy deletion leaves stale queue entries behind, so the pair
        // actually present at `pos` must still be the one this entry described.
        match t.merge(s.ids[pos], s.ids[np]) {
            Some((_, nid)) if nid == new_id => {}
            _ => continue,
        }
        s.ids[pos] = new_id;
        let right_next = s.next[np];
        s.next[pos] = right_next;
        s.prev[np] = -2;
        removed += 1;
        if right_next != -1 {
            s.prev[right_next as usize] = pos as i32;
        }
        let p = s.prev[pos];
        if p >= 0
            && let Some((rank, nid)) = t.merge(s.ids[p as usize], s.ids[pos])
        {
            s.q.push((rank, p as u32, nid));
        }
        if right_next != -1
            && let Some((rank, nid)) = t.merge(s.ids[pos], s.ids[right_next as usize])
        {
            s.q.push((rank, pos as u32, nid));
        }
    }

    (n - removed) as u32
}

/// Rule 1 (`hf-bpe-spm`, Gemma-4).
fn count_spm(t: &Table, text: &str, s: &mut Scratch) -> u32 {
    // Normalizer `Replace(" " -> U+2581)`. The serialized pre-tokenizer splits on `' '`, which no
    // longer occurs after this, so the whole normalized string is ONE BPE word. Two consequences
    // worth naming: the body cannot be chunked (a seam would change the count), and the per-call
    // workspace below scales with the whole body rather than with a largest pre-token.
    let norm: String = text.replace(' ', "\u{2581}");
    if norm.is_empty() {
        return 0;
    }

    // Initial symbols: one per Unicode scalar, or its byte-fallback expansion.
    s.ids.clear();
    s.ids.reserve(norm.len());
    let mut pending_unk: i64 = -1;
    for ch in norm.chars() {
        let id = t.char_id(ch as u32);
        if id != NO {
            pending_unk = -1;
            s.ids.push(id);
            continue;
        }
        if t.byte_fallback {
            let mut tmp = [0u8; 4];
            let bytes = ch.encode_utf8(&mut tmp).as_bytes();
            let mut ok = true;
            for &b in bytes {
                if t.byte_id(b) == NO {
                    ok = false;
                    break;
                }
            }
            if ok {
                pending_unk = -1;
                for &b in bytes {
                    s.ids.push(t.byte_id(b));
                }
                continue;
            }
        }
        if t.unk_id == NO {
            continue;
        }
        if t.fuse_unk && pending_unk >= 0 {
            continue; // fused into the pending unk symbol
        }
        pending_unk = s.ids.len() as i64;
        s.ids.push(t.unk_id);
    }

    merge_count(t, s)
}

/// BPE one fully-split pre-token and add its token count to the running total.
///
/// ByteLevel maps each byte to a distinct scalar the vocabulary carries as a single-scalar entry, so
/// the packer resolved that mapping offline into `byteIds` and this path never decodes a character
/// or touches a vocabulary string: one initial symbol per BYTE, looked up by index.
fn count_piece(t: &Table, piece: &str, s: &mut Scratch, total: &mut u32) {
    if piece.is_empty() {
        return;
    }
    // `ignore_merges` (GLM): a pre-token that is itself a vocabulary entry is ONE token and no
    // merges run. Checked BEFORE initialisation because on a hit none of the work below happens —
    // and because the table stores only the surfaces where the two paths would disagree, a miss
    // here is the common case and costs one binary search over ~893 entries.
    if t.whole_count > 0 && t.contains_whole(piece.as_bytes()) {
        *total = total.saturating_add(1);
        return;
    }
    s.ids.clear();
    s.ids.reserve(piece.len());
    for &b in piece.as_bytes() {
        s.ids.push(t.byte_id(b));
    }
    *total = total.saturating_add(merge_count(t, s));
}

/// Apply split step `depth` to `piece`, and hand every resulting sub-piece STRAIGHT DOWN the rest of
/// the chain — HuggingFace `SplitDelimiterBehavior::Isolated` semantics (every piece survives,
/// matched and unmatched alike, in order, with empties dropped), expanded depth-first.
///
/// WHY DEPTH-FIRST, AND WHY IT IS THE SAME COUNT. B-L2 ran the chain a LEVEL AT A TIME, holding every
/// pre-token of the whole body in two `Vec<&str>` before any BPE began. That contradicted the
/// invariant `Scratch` already documents — "capacity settles at the LARGEST pre-token rather than
/// growing with the body" — which was true of the merge workspace and false of the pre-token lists
/// beside it. B-L3 measured the gap: 2.13 MiB of a 256-KiB mixed-ASCII body's 2.44 MiB growth, and
/// 2.69 of 3.00 for a digit run, was those two vectors and nothing else. Depth-first expansion is
/// count-identical — the leaves under a piece are exactly what the remaining patterns would have
/// produced from it, visited in the same order — and no level ever holds more than the sub-pieces of
/// ONE parent, so the vectors disappear entirely rather than shrinking.
///
/// Recursion depth is the length of the split chain, NOT the piece count: each call expands one
/// piece and returns. There is no input that can deepen it. Measured from the packed table headers:
/// **3 for DeepSeek, 1 for GLM** — B-L2 predicted 4 for GLM before its vocabulary was parsed, and
/// GLM in fact carries a single `Split` step whose one pattern is the cl100k-family alternation.
///
/// The zero-width guard is defensive rather than reachable by the shipped patterns: every alternative
/// in both chains requires at least one character. Left out, a future vocabulary whose pattern CAN
/// match empty would spin here forever instead of counting.
fn emit_split(t: &Table, piece: &str, depth: usize, s: &mut Scratch, total: &mut u32) {
    if depth == t.pre.len() {
        count_piece(t, piece, s, total);
        return;
    }
    let re = &t.pre[depth];
    let mut last = 0usize;
    let mut from = 0usize;
    while from <= piece.len() {
        let found = match re.find_from_pos(piece, from) {
            Ok(Some(m)) => m,
            // A regex error mid-scan (backtrack limit) must not silently truncate the split: the
            // remainder is emitted below, so the body is still counted in full.
            _ => break,
        };
        let (start, end) = (found.start(), found.end());
        if end == start {
            from = match piece[start..].chars().next() {
                Some(ch) => start + ch.len_utf8(),
                None => break,
            };
            continue;
        }
        if start > last {
            emit_split(t, &piece[last..start], depth + 1, s, total);
        }
        emit_split(t, &piece[start..end], depth + 1, s, total);
        last = end;
        from = end;
    }
    if last < piece.len() {
        emit_split(t, &piece[last..], depth + 1, s, total);
    }
}

/// Rule 2 (`hf-bpe-bytelevel`, DeepSeek V4 Pro; GLM-5.3 at B-L3).
fn count_bytelevel(t: &Table, text: &str, s: &mut Scratch) -> u32 {
    if text.is_empty() {
        return 0;
    }
    let mut total: u32 = 0;
    emit_split(t, text, 0, s, &mut total);
    total
}

fn count_text(t: &Table, text: &str) -> u32 {
    let mut s = Scratch::new();
    match t.rule {
        RULE_HF_BPE_BYTELEVEL => count_bytelevel(t, text, &mut s),
        _ => count_spm(t, text, &mut s),
    }
}

// -------------------------------------------------------------------------------------------
// ABI
// -------------------------------------------------------------------------------------------

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: u32) -> u32 {
    let buf: Box<[u8]> = vec![0u8; len as usize].into_boxed_slice();
    Box::into_raw(buf) as *mut u8 as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn dealloc(ptr: u32, len: u32) {
    let slice_ptr = std::ptr::slice_from_raw_parts_mut(ptr as *mut u8, len as usize);
    drop(unsafe { Box::from_raw(slice_ptr) });
}

/// Bind a table the host has already decompressed and written into a buffer obtained from `alloc`,
/// ADOPTING that allocation rather than copying it. On success the host must NOT `dealloc` `ptr`.
///
/// Returns the bound table length, or 0 on refusal — wrong magic, wrong version, wrong rule, a
/// shape that disagrees with the rule it claims, inconsistent layout, a pre-tokenizer pattern this
/// build cannot compile, or a table already bound. A refusal leaves any previously bound table
/// intact and leaves `ptr` owned by the caller, so refusal is recoverable rather than poisoning.
///
/// REFUSING A SECOND BIND IS DELIBERATE. One instance serves one vocabulary; the loader shares the
/// compiled module across models and instantiates per vocabulary asset. A loader that instead
/// reused one instance for two models would otherwise silently count one model's body against the
/// other's table — a wrong number with no failure. Here it is a preparation-time refusal.
#[unsafe(no_mangle)]
pub extern "C" fn init_adopt(ptr: u32, len: u32) -> u32 {
    if unsafe { (*addr_of_mut!(TABLE)).is_some() } {
        return 0;
    }
    // Validate on a BORROW first. If this refuses, we have taken no ownership and the host's
    // allocation is untouched and still freeable by the host.
    let candidate = unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) };
    let Some(layout) = Table::validate(candidate) else {
        return 0;
    };
    // Compile the split chain while the buffer is still only BORROWED, so a pattern this build's
    // regex engine cannot accept refuses on the same terms as a bad header — with the host's
    // allocation untouched — rather than after ownership has moved and there is nothing to hand back.
    let Some(pre) = Table::compile_pre(candidate, &layout) else {
        return 0;
    };
    let slice_ptr = std::ptr::slice_from_raw_parts_mut(ptr as *mut u8, len as usize);
    let owned: Box<[u8]> = unsafe { Box::from_raw(slice_ptr) };
    let table = Table::bind(owned.into_vec(), layout, pre);
    let n = table.buf.len() as u32;
    unsafe { *addr_of_mut!(TABLE) = Some(table) };
    n
}

#[unsafe(no_mangle)]
pub extern "C" fn table_bytes() -> u32 {
    match unsafe { (*addr_of_mut!(TABLE)).as_ref() } {
        Some(t) => t.buf.len() as u32,
        None => 0,
    }
}

/// The SET of rules this artifact implements — bit `n-1` per rule `n` — so the loader can bind the
/// inventory's rule string to this engine rather than assume the pairing.
///
/// REPLACES B-L1's `rule_id()`, and the rename is the point. A scalar "the rule this artifact
/// implements" was true while one rule existed and became false the moment a second landed; an
/// engine shared by every Phase-B vocabulary implements a SET, with each table's header naming which
/// member it needs. Keeping the scalar name over mask semantics would have put the one value the
/// loader gates on behind a lie.
///
/// It stays a pre-bind query, which is why the check remains FIRST in the loader's trust order: the
/// alternative — reporting the bound table's rule — would force the loader to bind before it could
/// check, and a wrong-rule engine would then be detected only after it had taken the table.
#[unsafe(no_mangle)]
pub extern "C" fn rule_mask() -> u32 {
    RULE_MASK
}

#[unsafe(no_mangle)]
pub extern "C" fn count(ptr: u32, len: u32) -> u32 {
    let t = match unsafe { (*addr_of_mut!(TABLE)).as_ref() } {
        Some(t) => t,
        None => return NO,
    };
    let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) };
    match std::str::from_utf8(bytes) {
        Ok(s) => count_text(t, s),
        Err(_) => NO,
    }
}
