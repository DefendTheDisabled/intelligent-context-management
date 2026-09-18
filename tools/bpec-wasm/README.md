# `bpec-wasm` — the compact count-only WebAssembly BPE core

CP-ctx-058 Phase B, landing B-L1. Build tooling, **not** part of the published npm package: `files`
in `package.json` is `dist/ bin/ README.md LICENSE`, so nothing under `tools/` is published. Proved
rather than asserted — `npm pack --dry-run` lists 7 files and 0 matching `tools/`, `.rs`, `Cargo` or
`bpec-pack`.

## What ships, and what does not

| Artifact | Path | Role |
| --- | --- | --- |
| Engine | `lib/accounting/assets/bpec_wasm.wasm` | One binary, every Phase-B model |
| Per-model table | `lib/accounting/assets/<model>/<model>.bpec.zst` | Produced by `tools/bpec-pack` |
| This crate | `tools/bpec-wasm/` | Source for the engine; build-time only |

The rule id lives in the **table header**, not in the artifact, so adding a model ships a data file
rather than a second binary.

## Reproduction

Same-host build determinism, verified: two builds from **fresh** `CARGO_TARGET_DIR`s produced
byte-identical output.

```
engine bytes   22357
engine sha256  e5e0ddb1b921def84e4d84688bb529255a48be612b61c6ea51f497bec6386e07
```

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

**No vendor tree and no registry index are needed.** This crate has zero dependencies, so `--offline`
resolves trivially — a deliberate property, not an accident (see below). That is a materially
weaker reproduction requirement than the `utok` candidate's, which needs a canonical vendor path
override to reproduce its bytes.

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
| `rule_id() -> u32` | The rule this artifact implements (`1` = `hf-bpe-spm`) |

`init_adopt` validates on a **borrow** before taking ownership, so a refused table leaves the host's
allocation untouched and still freeable. It refuses a second bind because one instance serves one
vocabulary: the loader shares the compiled `Module` across models — the expensive half — and
instantiates once per vocabulary asset. A loader that reused one instance for two models would
otherwise silently count one model's body against the other's table, a wrong number with no failure.

## Measured, B-L1

Gemma-4 E4B — the largest vocabulary in the Phase-B roster, and the worst case on both memory axes
because its rule has no pre-tokenizer split, so the per-call workspace scales with the whole body.

| | Value |
| --- | --- |
| Engine | 22,357 B |
| Data file (zstd-19) | 4,129,242 B, from 32,169,626 B of upstream JSON |
| Table, decompressed | 8,393,360 B |
| Linear memory, steady / high-water | 9.13 MiB / **19.81 MiB** (20,774,912 B) |
| Cold init | 18–22 ms |
| Conformance | **217/217**, Node 24 · Bun 1.3.14 win32 · Bun 1.3.14 linux |

Linear memory and the corpus signature are **byte-identical** across all three runtimes: the module
owns its allocator, so the ~1.5× Bun penalty that dogged the JavaScript form does not exist here.
`19.81 MiB` is the module-owned figure and the one to hold against the ceiling (Claude WASM ~1 MiB
*proper*, o200k ~29 MiB *acceptable*).
