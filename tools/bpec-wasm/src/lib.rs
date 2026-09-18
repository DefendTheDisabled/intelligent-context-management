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
//! 12  charCount u32 | 16 mergeCount u32 | 20 rsv u32 | 24 byteFallbackIds[256] u32
//! ..  chars:  charCount  x { u32 codepoint, u32 id }                    sorted by codepoint
//! ..  merges: mergeCount x { u64 (left<<32|right), u32 rank, u32 newId } sorted by key
//! ```
//!
//! # Rule coverage
//!
//! Rule 1 (`hf-bpe-spm`) only: normalize `' '` → `U+2581`, then BPE the whole normalized string as
//! one word, with byte fallback. That is Gemma-4's rule exactly — its serialized pre-tokenizer
//! `Split(" ", MergedWithPrevious)` is a no-op because the normalizer has already removed every
//! space, which is why this rule needs no regex engine at all. The ByteLevel (`hf-bpe-bytelevel`)
//! and tiktoken rules land in B-L2…B-L4 and bring a regex layer with them.
//!
//! # ABI — raw `extern "C"`, no wasm-bindgen
//!
//! - `alloc(len) -> ptr` / `dealloc(ptr, len)` — exact-size boxed slices.
//! - `init_adopt(ptr, len) -> u32` — ADOPT a host-written buffer as the table. Returns the bound
//!   length, or 0 on refusal. On success the host must NOT `dealloc` that pointer.
//! - `count(ptr, len) -> u32` — token count of the UTF-8 text at `[ptr, ptr+len)`; `u32::MAX` on
//!   refusal (no table bound, or invalid UTF-8).
//! - `table_bytes() -> u32` — bound table size; 0 when unbound.
//! - `rule_id() -> u32` — the rule this artifact implements, for loader-side rule binding.

use std::ptr::addr_of_mut;

/// Sentinel for "absent". Doubles as `count`'s refusal value: a body can never have 2^32-1 tokens.
const NO: u32 = 0xffff_ffff;
/// Fixed header: 24 scalar bytes + a 256-entry byte-fallback map.
const HEAD: usize = 24 + 1024;
/// The single rule this artifact implements. Checked against the table header at bind time.
const RULE_HF_BPE_SPM: u8 = 1;

struct Table {
    buf: Vec<u8>,
    byte_fallback: bool,
    fuse_unk: bool,
    unk_id: u32,
    char_count: usize,
    merge_count: usize,
    chars_off: usize,
    merges_off: usize,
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
    fn validate(buf: &[u8]) -> Option<usize> {
        // Header shape first, so every read below is already in bounds.
        if buf.len() < HEAD || &buf[0..4] != b"BPEC" || buf[4] != 1 || buf[5] != RULE_HF_BPE_SPM {
            return None;
        }
        let char_count = rd_u32(buf, 12) as usize;
        let merge_count = rd_u32(buf, 16) as usize;
        // Checked arithmetic: a hostile header must not wrap into a plausible offset.
        let merges_off = HEAD.checked_add(char_count.checked_mul(8)?)?;
        let end = merges_off.checked_add(merge_count.checked_mul(16)?)?;
        // Exact equality, not `<=`: a padded buffer is as much a layout disagreement as a
        // truncated one, and admitting either would let a partially-correct table bind.
        if end != buf.len() { None } else { Some(merges_off) }
    }

    /// Bind a buffer `validate` has already accepted.
    fn bind(buf: Vec<u8>, merges_off: usize) -> Self {
        let flags = buf[6];
        let unk_id = rd_u32(&buf, 8);
        let char_count = rd_u32(&buf, 12) as usize;
        let merge_count = rd_u32(&buf, 16) as usize;
        Self {
            buf,
            byte_fallback: flags & 1 != 0,
            fuse_unk: flags & 2 != 0,
            unk_id,
            char_count,
            merge_count,
            chars_off: HEAD,
            merges_off,
        }
    }

    #[inline]
    fn byte_id(&self, b: u8) -> u32 {
        rd_u32(&self.buf, 24 + usize::from(b) * 4)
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

fn count_text(t: &Table, text: &str) -> u32 {
    // Normalizer `Replace(" " -> U+2581)`. The serialized pre-tokenizer splits on `' '`, which no
    // longer occurs after this, so the whole normalized string is ONE BPE word. Two consequences
    // worth naming: the body cannot be chunked (a seam would change the count), and the per-call
    // workspace below scales with the whole body rather than with a largest pre-token.
    let norm: String = text.replace(' ', "\u{2581}");
    if norm.is_empty() {
        return 0;
    }

    // Initial symbols: one per Unicode scalar, or its byte-fallback expansion.
    let mut c: Vec<u32> = Vec::with_capacity(norm.len());
    let mut pending_unk: i64 = -1;
    for ch in norm.chars() {
        let id = t.char_id(ch as u32);
        if id != NO {
            pending_unk = -1;
            c.push(id);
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
                    c.push(t.byte_id(b));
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
        pending_unk = c.len() as i64;
        c.push(t.unk_id);
    }

    let n = c.len();
    if n == 0 {
        return 0;
    }

    // Doubly linked symbol list. `prev == -2` marks a retired symbol, so no separate liveness
    // array is allocated.
    let mut prev: Vec<i32> = Vec::with_capacity(n);
    let mut next: Vec<i32> = Vec::with_capacity(n);
    for i in 0..n {
        prev.push(i as i32 - 1);
        next.push(if i + 1 == n { -1 } else { i as i32 + 1 });
    }

    let mut q = Heap { a: Vec::with_capacity(n) };
    for i in 0..n.saturating_sub(1) {
        if let Some((rank, new_id)) = t.merge(c[i], c[i + 1]) {
            q.push((rank, i as u32, new_id));
        }
    }

    let mut removed = 0usize;
    while let Some((_, pos_u, new_id)) = q.pop() {
        let pos = pos_u as usize;
        if prev[pos] == -2 {
            continue;
        }
        let np = next[pos];
        if np == -1 {
            continue;
        }
        let np = np as usize;
        // Expired-entry guard: lazy deletion leaves stale queue entries behind, so the pair
        // actually present at `pos` must still be the one this entry described.
        match t.merge(c[pos], c[np]) {
            Some((_, nid)) if nid == new_id => {}
            _ => continue,
        }
        c[pos] = new_id;
        let right_next = next[np];
        next[pos] = right_next;
        prev[np] = -2;
        removed += 1;
        if right_next != -1 {
            prev[right_next as usize] = pos as i32;
        }
        let p = prev[pos];
        if p >= 0
            && let Some((rank, nid)) = t.merge(c[p as usize], c[pos])
        {
            q.push((rank, p as u32, nid));
        }
        if right_next != -1
            && let Some((rank, nid)) = t.merge(c[pos], c[right_next as usize])
        {
            q.push((rank, pos as u32, nid));
        }
    }

    (n - removed) as u32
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
/// Returns the bound table length, or 0 on refusal — wrong magic, wrong version, wrong rule,
/// inconsistent layout, or a table already bound. A refusal leaves any previously bound table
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
    let Some(merges_off) = Table::validate(candidate) else {
        return 0;
    };
    let slice_ptr = std::ptr::slice_from_raw_parts_mut(ptr as *mut u8, len as usize);
    let owned: Box<[u8]> = unsafe { Box::from_raw(slice_ptr) };
    let table = Table::bind(owned.into_vec(), merges_off);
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

/// The rule this artifact implements, so the loader can bind rule id to engine rather than assume.
#[unsafe(no_mangle)]
pub extern "C" fn rule_id() -> u32 {
    u32::from(RULE_HF_BPE_SPM)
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
