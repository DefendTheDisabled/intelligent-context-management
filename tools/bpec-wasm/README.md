# `bpec-wasm` — the compact count-only WebAssembly BPE core

CP-ctx-058 Phase B, landings B-L1 (rule 1) and B-L2 (rule 2). Build tooling, **not** part of the
published npm package: `files` in `package.json` is `dist/ bin/ README.md LICENSE`, so nothing under
`tools/` is published. Proved rather than asserted — `npm pack --dry-run` matches **0** entries on
root-anchored `^tools/`, with `^dist/` = 604 and `^bin/` = 4 as the positive control showing the
query can match something that *is* shipped. (B-L1's first run of this check matched the substring
`tools/` and falsely hit 48 `dist/lib/tools/` entries; B-L1b corrected it to the root anchor.)

## What ships, and what does not

| Artifact | Path | Role |
| --- | --- | --- |
| Engine | `lib/accounting/assets/bpec_wasm.wasm` | One binary, every Phase-B model |
| Per-model table | `lib/accounting/assets/<model>/<model>.bpec.zst` | Produced by `tools/bpec-pack` |
| This crate | `tools/bpec-wasm/` | Source for the engine; build-time only |

The rule id lives in the **table header**, not in the artifact, so adding a model ships a data file
rather than a second binary.

## Rules

| Rule | `ruleId` | Model | Shape |
| --- | --- | --- | --- |
| 1 | `hf-bpe-spm-r1` | Gemma-4 E4B | `Replace(" " → U+2581)`, whole string as one BPE word, byte fallback. **No regex.** |
| 2 | `hf-bpe-bytelevel-r1` | DeepSeek V4 Pro (GLM-5.3 at B-L3) | Regex `Split` chain → ByteLevel → per-piece BPE. One initial symbol per **byte**. |

Both rules share the merge engine (`merge_count`) and differ only in initialisation and
pre-tokenization. **Rule 2's patterns travel in the table, not in this artifact**, because GLM's split
chain is not DeepSeek's — hard-coding one model's patterns would need a rule per model and defeat the
"add a model, ship a data file" property.

## Reproduction

Same-host build determinism, verified: two builds from **fresh** `CARGO_TARGET_DIR`s produced
byte-identical output.

```
engine bytes   862191
engine sha256  6ea63d41d418dd76d8794bf9e6872f264264dcb1ef1536c951da8cff5c59c744
```

B-L2's artifact was 862,521 B / `9d51b8a6…`; B-L3's streaming rewrite of rule 2's split expansion took
330 bytes off it. Both figures were reproduced from this toolchain while calibrating that delta, and a
build of the UNMODIFIED crate from a different absolute path reproduced B-L2's digest exactly — so the
artifact depends on the source, not on where it is built.

B-L1's artifact was 22,357 B / `e5e0ddb1b921def84e4d84688bb529255a48be612b61c6ea51f497bec6386e07`,
and that build is still reproducible from this toolchain — it was re-run byte-identically while
measuring B-L2's size delta, which is how the recipe below was calibrated before being trusted.

Required toolchain — the same pin the Claude `utok` candidate uses, and the same one whose recipe
reproduced that artifact 3/3 (`testing/model-tokenizers/cp-ctx-058/README.md` §3):

- `nightly-2026-08-08`, target `wasm32-unknown-unknown`
- self-contained at
  `%LOCALAPPDATA%\Temp\opencode\cp053-phase-b-20260903-partner-gpt\workers\utok-wasm\toolchain\`
  (`cargo` = `CARGO_HOME`, `rustup` = `RUSTUP_HOME`)

```powershell
$tc    = "$env:LOCALAPPDATA\Temp\opencode\cp053-phase-b-20260903-partner-gpt\workers\utok-wasm\toolchain"
$cargo = "$tc\rustup\toolchains\nightly-2026-08-08-x86_64-pc-windows-msvc\bin\cargo.exe"
$env:CARGO_HOME = "$tc\cargo"; $env:RUSTUP_HOME = "$tc\rustup"
$env:CARGO_TARGET_DIR = "<ABSENT_FRESH_TARGET_DIR>"

& $cargo build --release --target wasm32-unknown-unknown `
    --manifest-path tools/bpec-wasm/Cargo.toml --offline

Copy-Item "$env:CARGO_TARGET_DIR\wasm32-unknown-unknown\release\bpec_wasm.wasm" `
    lib/accounting/assets/bpec_wasm.wasm -Force
```

**⚠ B-L2 FALSIFIED B-L1's "no vendor tree and no registry index are needed".** That claim rested on
the crate having zero dependencies. Rule 2's split chain needs lookaround (`\s+(?!\S)`, in both
DeepSeek's and GLM's patterns), which the lighter `regex` crate cannot express, so `fancy-regex` is
load-bearing rather than a convenience — and `--offline` now requires the pinned closure to be present
in `CARGO_HOME` first:

```
fancy-regex 0.19.2 · regex-automata 0.4.18 · regex-syntax 0.8.11
aho-corasick 1.1.5 · memchr 2.8.3 · bit-set 0.8.0 · bit-vec 0.8.0
```

Exact versions are pinned in `Cargo.lock`; crates.io package digests and the licence elections are in
`lib/accounting/licenses/NOTICES.md` §2. A first build on a machine without them needs one online
`cargo fetch`; after that `--offline` resolves as before. The requirement is now comparable to the
`utok` candidate's rather than materially weaker than it.

**Why the feature set is spelled out rather than left at default** is measured, and the reasoning plus
the forward figures for B-L3/B-L4 live in `Cargo.toml` beside the dependency block — not repeated here,
so there is one home for it.

**Line endings and source path do not reach the artifact — tested, not assumed.** `core.autocrlf`
is `true` at system level and `.gitattributes` does not cover `tools/`, so a fresh checkout here
materialises this source as CRLF while the committed blobs are LF. A build from a CRLF copy (430 CR
bytes in `lib.rs`) at a *different* absolute path produced byte-identical output — same 22,357 B,
same SHA-256. So no `.gitattributes` pin is warranted for `tools/`, and reproduction is robust to
both checkout EOL and crate location. Had this differed, the artifact's digest would have depended
on how the repository happened to be checked out, which is exactly the class of defect the
`/lib/accounting/assets/** -text` pin exists to prevent for the shipped bytes.

## Why there is no decompressor

The prototype embedded `ruzstd` so the module could decompress its own table. Measurement retired
that path, and the reason generalises:

| Binding mode | Linear-memory high-water |
| --- | --- |
| zstd decoded **inside** the module | 46.31 MiB |
| raw container copied with `to_vec()` | 17.19 MiB |
| **host-decompressed, adopted in place** | **9.13 MiB** |

WebAssembly linear memory only ever grows, so the decoder's transient working set becomes the
permanent steady state. Removing the dependency makes the measured-wrong path *unrepresentable*
rather than merely discouraged — and it cut the engine from 117,032 B to 22,357 B, because the zstd
decoder was most of the artifact.

The host decompresses (`node:zlib` zstd, present on both Node 24 and Bun 1.3.14) and hands the
module final bytes; `init_adopt` takes ownership of that buffer in place. Node measurement with a
calibrated counter confirms the host-side buffer then releases in full (8 of 8 MiB).

## ABI

| Export | Contract |
| --- | --- |
| `alloc(len) -> ptr` | Exact-size boxed slice |
| `dealloc(ptr, len)` | Frees an `alloc` result |
| `init_adopt(ptr, len) -> u32` | Adopts a host-written table; returns bound length, `0` on refusal. On success the host must **not** `dealloc`. Refuses a **second** bind. |
| `count(ptr, len) -> u32` | Token count of UTF-8 text; `u32::MAX` on refusal |
| `table_bytes() -> u32` | Bound table size, `0` when unbound |
| `rule_mask() -> u32` | The **set** of rules implemented, bit `n-1` per rule `n`. Currently `0b11` = rules 1 and 2 |

**B-L2 renamed `rule_id` to `rule_mask`, and the rename is the point.** A scalar "the rule this
artifact implements" was true while one rule existed and became false the moment a second landed: one
engine serves every Phase-B vocabulary, and each table's header names the member it needs. Keeping the
scalar name over mask semantics would have put the one value the loader gates on behind a lie. It
stays a **pre-bind** query, which is what keeps rule binding first in the loader's trust order —
reporting the bound table's rule instead would force a bind before the check could run.

`init_adopt` validates on a **borrow** before taking ownership, so a refused table leaves the host's
allocation untouched and still freeable. It refuses a second bind because one instance serves one
vocabulary: the loader shares the compiled `Module` across models — the expensive half — and
instantiates once per vocabulary asset. A loader that reused one instance for two models would
otherwise silently count one model's body against the other's table, a wrong number with no failure.

## Measured

Per model, Node 24.12.0 (the full Node/Bun-win32/Bun-linux matrix is measured separately and its
results are committed under `testing/model-tokenizers/cp-ctx-058/results/`).

| | Gemma-4 E4B (rule 1) | DeepSeek V4 Pro (rule 2) |
| --- | --- | --- |
| Upstream JSON | 32,169,626 B | 6,367,146 B |
| Data file (zstd-19) | 4,129,242 B | 984,733 B |
| Table, decompressed | 8,393,360 B | 2,045,092 B |
| Linear memory, steady | 9.25 MiB | **3.69 MiB** |
| Linear memory, after a 256-KiB ASCII body | 19.81 MiB | **6.13 MiB** |
| Linear memory, high-water | **19.81 MiB** (20,774,912 B) | **19.88 MiB** (20,840,448 B) |
| Conformance | **217/217** | **1,476/1,476** |

Linear memory and the corpus signature are **byte-identical** across runtimes: the module owns its
allocator, so the ~1.5× Bun penalty that dogged the JavaScript form does not exist here. Gemma's
`a896f073d4eae34495c194b9150386052336f69d4f3a9f4f64510bc471efdd7d` is **unchanged from B-L1** — the
strongest available evidence that extracting the shared `merge_count`, extending the validator and
repurposing the header's reserved u32 moved nothing about rule 1.

### What the regex layer cost, localized

The engine grew 22,357 → 862,191 B, but **only 131,072 B of that reaches linear memory**: instantiate
goes 1.06 → 1.19 MiB. That is what Gemma pays for a regex engine it never uses, and it is the price of
the one-artifact architecture — recorded rather than hidden.

### Where per-call memory actually goes — B-L3 attributed it, and corrected this file

B-L2 reported aggregates and named a cause: a 256-KiB run of spaces "becomes a single BPE word", and
was therefore "**not reducible without changing counts**". **B-L3 measured the stages and both halves
of that were wrong.** Four builds of this source, each an early return at a stage boundary, on a FRESH
instance per reading (linear memory never shrinks, so a second shape on one instance reports the
high-water rather than its own cost). Growth for a 256-KiB body, in MiB:

| shape | rule | input copy | normalise / split | symbol arrays | merge heap | total |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| ASCII | 1 | 0.31 | 0.88 | 5.00 | 4.63 | 10.81 |
| whitespace | 1 | 0.31 | 1.94 | 5.75 | 4.63 | 12.63 |
| ASCII | 2 | 0.31 | 2.13 | 0 | 0 | 2.44 |
| whitespace | 2 | 0.31 | **11.94** | 0 | 3.06 | 15.31 |

Rule 2's whitespace peak is **not** the BPE word — that is the 3.06 column. It is 11.94 MiB inside the
split chain, and a control discriminates which part: a 256-KiB run matched whole by the `[\p{L}\p{M}]+`
arm costs **0**, while the same length matched by `\s+(?!\S)` costs 11.94. So the driver is the
**backtracking stack `fancy-regex` needs for the LOOKAHEAD**, not unbounded repetition, and not BPE.
It scales with the matched run: 4 KiB → 0, 16 KiB → 0.44, 64 KiB → 3.06, 256 KiB → 11.94.

The other 2.13 MiB — the whole of rule 2's cost on ordinary text — was the two `Vec<&str>` holding
every pre-token of the body. **That part was reducible, and B-L3 reduced it to nothing** by expanding
the split chain depth-first (`emit_split`), which makes true the invariant `Scratch` already claimed.

### Why the size range moved, and what it changed

Every Phase-B figure through B-L2 was taken at 256 KiB, the largest body in the conformance oracle. A
production census showed the ordinary body counter is not handed individual bodies at all —
`countBatch` is "exactly one count of `texts.join(' ')`" — and the realized joined input reaches a
measured **2.35 MiB**. Re-measured there, on the streamed engine:

| body | rule 2 growth | × body | rule 1 growth | × body |
| ---: | ---: | ---: | ---: | ---: |
| 256 KiB | 0.31 MiB | 1.3 | 10.81 MiB | 43.3 |
| 1 MiB | 1.06 MiB | 1.1 | 41.81 MiB | 41.8 |
| 2.35 MiB | **2.38 MiB** | **1.0** | **102.25 MiB** | **43.6** |

Rule 2 is now flat in the body — 20.56 MiB before the rewrite, 2.38 after, and 14% faster. **Rule 1 is
not, and cannot be**: Gemma's pre-tokenizer is a no-op, so the body *is* one BPE word, and ~43× is what
that costs. That is a property of Gemma's published tokenizer, not of this engine; HuggingFace's own
implementation would pay it with a heap `String` per token on top.

For scale, the counter the 29 MiB figure comes from: **o200k on that same 2.35 MiB body spends 45.37
MiB RSS peak and still holds 30.43 MiB after a forced GC.** The ceiling was a resident figure, never a
per-count one.

### Consequence, and the mechanism that bounds it

Linear memory never returns on its own — measured: a second large body costs nothing, and a later
small one never brings the figure down. So the host loader recycles: when an instance sits more than
4 MiB above its own post-`init_adopt` steady state, the next count re-binds it into a fresh instance of
the cached module (18.0 ms for Gemma's 4.1 MB table, 6.1 ms for DeepSeek's 985 KB). Steady is the
envelope; a peak is transient rather than pinned.

What that leaves open, escalated rather than absorbed: **rule 1's transient peak on a real input is
102 MiB.** It returns, but it is reached. Two models resident, measured on the streamed engine:

| two models resident | total | vs 29 MiB |
| --- | ---: | --- |
| steady | 12.94 MiB | within |
| after a 256-KiB ASCII body each | 24.06 MiB | within (was 26.19) |
| after a 256-KiB whitespace body each | **41.00 MiB** | **exceeded**, then recycled to steady |

Reaching the two-model state requires a mid-session switch between two Phase-B models, and today no
route selects either.
