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
engine bytes   862521
engine sha256  9d51b8a6c30fb7fe41d1aadb1946d60ea6acb4f8441d750e2794ac7319e03fc5
```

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

The engine grew 22,357 → 862,521 B, but **only 131,072 B of that reaches linear memory**: instantiate
goes 1.06 → 1.19 MiB. That is what Gemma pays for a regex engine it never uses, and it is the price of
the one-artifact architecture — recorded rather than hidden.

### The whitespace shape, and an honest bound problem

Rule 2's workspace is bounded by the largest **pre-token**, so a 256-KiB ASCII body costs it 6.13 MiB
against rule 1's 19.81 MiB. One shape defeats that: a 256-KiB run of spaces is matched **whole** by
`\s+(?!\S)`, becomes a single BPE word, and takes rule 2 to 19.88 MiB. It is also the slowest input
for both rules (123 / 178 ms). Not a leak — the rule's own mechanism, and **not reducible without
changing counts**, since that pre-token cannot be split.

Consequence for the stated ceiling (Claude WASM ~1 MiB *proper*, o200k ~29 MiB *acceptable*), summing
the two instances' linear memory because each instance owns its own:

| two models resident | total | vs 29 MiB |
| --- | ---: | --- |
| steady | 12.94 MiB | within |
| after a 256-KiB ASCII body each | 25.94 MiB | within |
| after a 256-KiB whitespace body each | **39.69 MiB** | **exceeded** |

**This is escalated, not absorbed.** The breach is not caused by B-L2: B-L1's Gemma alone was already
19.81 MiB, so two Phase-B models were always going to sum past 29 MiB on adversarial input, and
withdrawing `fancy-regex` would not move it. The plan's `~22.8 MB for all four resident` projection
counted **table bytes only** and said so, so this supplements that figure with the term it omitted
rather than contradicting it. Four models resident would be worse, which makes it a B-L3/B-L4
constraint as well. Reaching the two-model state also requires a mid-session switch between two
Phase-B models, and today no route selects either.
