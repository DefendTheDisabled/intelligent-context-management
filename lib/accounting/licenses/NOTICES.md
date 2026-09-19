# Third-party notices — ICM ordinary body counters

The ICM product package ships **two** count-only WebAssembly engines and the data tables they read.
Every artifact below is checked in, byte-pinned in `lib/accounting/qualified-inventory.json`, and
verified against that pin before it is executed or interpreted.

## 1. `claude_utok_wasm_*.wasm` — the Claude family engine (CP-ctx-053)

Derived from the following pinned material:

- **oh-my-pi / utok Claude core**, commit `c4da0d08e8275659f3e09cf381c7df7018a19025`, MIT. See `oh-my-pi-MIT.txt`.
- **ctok 1.2.0**, commit `db492d54e457a235ff62a7283d449736a7d9342e`, MIT. Its measured vocabulary supplied the compact embedded vocabulary. See `ctok-MIT.txt`.
- **xutf 1.4.0**, crates.io package SHA-256 `a14f3ca7038796715a5f5fd1c22aac21423b4f86fd9ef5585ef1744a5cfc573e`, MIT. See `xutf-MIT.txt`.
- **ruzstd 0.9.0**, crates.io package SHA-256 `a252f5e20f038fe7b4ea53e073e65398d652c864cc162fc77c56c2f13717b888`, MIT. See `ruzstd-MIT.txt`.

## 2. `bpec_wasm.wasm` — the compact BPE engine (CP-ctx-058 Phase B)

One shared engine reads a per-model table packed offline; the counting rule travels in each table's
header rather than in the artifact. Source: `tools/bpec-wasm`, built for `wasm32-unknown-unknown`.

B-L1's engine had **no dependencies at all**. B-L2 added a regex engine, because rule
`hf-bpe-bytelevel`'s pre-tokenizer chain uses negative lookahead (`\s+(?!\S)`), which the lighter
`regex` crate cannot express. These crates are compiled **into** the shipped artifact:

| Crate | Version | crates.io package SHA-256 | Licence elected | Text |
|---|---|---|---|---|
| `fancy-regex` | 0.19.2 | `d301f5bf187b3c295fce6468d3875037a0bccc5f6b151c63cac2f85babf21912` | MIT | `fancy-regex-MIT.txt` |
| `regex-automata` | 0.4.18 | `ad8553b9b26413251cbf30e620595c7a41b3887f03da04579c0e6b0d6a06b4b2` | MIT, of `MIT OR Apache-2.0` | `rust-regex-MIT.txt` |
| `regex-syntax` | 0.8.11 | `d6f6ff9a378485b298a5286656da665ba74413d36db0979633275d2e708145d4` | MIT, of `MIT OR Apache-2.0` | `rust-regex-MIT.txt` |
| `aho-corasick` | 1.1.5 | `c982642fa9e8606056828ee9a8505737230110bb1099153c79efe865c59d12ba` | MIT, of `Unlicense OR MIT` | `aho-corasick-memchr-MIT.txt` |
| `memchr` | 2.8.3 | `cf8baf1c55e62ffcace7a9f06f4bd9cd3f0c4beb022d3b367256b91b87513d98` | MIT, of `Unlicense OR MIT` | `aho-corasick-memchr-MIT.txt` |
| `bit-set` | 0.8.0 | `08807e080ed7f9d5433fa9b275196cfc35414f66a0c79d864dc51a0d825231a3` | MIT, of `Apache-2.0 OR MIT` | `bit-set-bit-vec-MIT.txt` |
| `bit-vec` | 0.8.0 | `5e764a1d40d510daf35e07be9eb06e75770908c27d411ee6c92109c9840eaaf7` | MIT, of `Apache-2.0 OR MIT` | `bit-set-bit-vec-MIT.txt` |

**Three licence files each cover two crates because the texts are byte-identical**, not as a
shortcut: `regex-automata`/`regex-syntax` are one project (rust-lang/regex) and their `LICENSE-MIT`
files share SHA-256; the same holds for `aho-corasick`/`memchr` and for `bit-set`/`bit-vec`. Shipping
duplicate files under different names would assert a distinction that does not exist. The exact
resolved versions are pinned in `tools/bpec-wasm/Cargo.lock`.

## 3. Vocabulary tables read by `bpec_wasm.wasm`

Each table is **packed offline from an upstream `tokenizer.json`** and contains **token ids and merge
ranks only — no upstream token surface forms**. That is a property of both shipped rules rather than a
policy: `hf-bpe-spm` resolves its merges to id pairs offline and initialises from code points, and
`hf-bpe-bytelevel` initialises from a 256-entry byte→id map, so neither engine path ever reads a
vocabulary string. The upstream artifacts themselves are not redistributed.

- **DeepSeek V4 Pro** — `deepseek-ai/DeepSeek-V4-Pro`, revision `b5968e9190ef611bbf34a7229255be88a0e937c1`;
  `tokenizer.json` 6,367,146 bytes, SHA-256 `8f9f37ca37fdc4f5fd36d5cf4d3b0e8392edb4e894fd10cc0d70b4957c8633cf`.
  **MIT**, from the pinned repository's own `LICENSE` (1,084 bytes, SHA-256
  `f2c6c602815669d292889e5be8c802f2ed950653b77999b1584e8e6aed25d040`). See `deepseek-v4-pro-MIT.txt`.
- **Gemma-4 E4B IT** — `google/gemma-4-E4B-it`, revision `ee0ef6023621cff504d758262d4e04895a5af4a2`;
  `tokenizer.json` 32,169,626 bytes, SHA-256 `cc8d3a0ce36466ccc1278bf987df5f71db1719b9ca6b4118264f45cb627bfe0f`.
  **Apache-2.0**, see `Apache-2.0.txt` — but recorded honestly: **the pinned repository tree carries no
  `LICENSE` file**. The basis is the model card's `license: apache-2.0` together with Google's retained
  Apache License 2.0 page for Gemma, which is an inference from two external artifacts rather than a
  file in the tree. Google's terms page states that Gemma 4 is governed by the Gemma 4 licence rather
  than the older custom Gemma terms, so those terms are not silently imported. If a future revision
  becomes gated or adds a differing licence file, that is a new asset identity and returns for review.

## 4. Unicode data

Unicode-derived tables appear in two independent places: the Claude engine's 15.1/16.0 compatibility
tables, and `regex-syntax`'s `General_Category` and Perl character-class tables compiled into
`bpec_wasm.wasm`. See `Unicode-License.txt`.

## 5. Provenance

The product driver is `lib/accounting/wasm-body-counter.ts`; the Phase-B research CLI
`count-body.mjs` is not imported or packaged as the driver. One driver serves both engines — the two
*loaders* in front of it are `lib/accounting/wasm-asset-engine.ts` (Claude artifacts, one shared
instance per artifact) and `lib/accounting/vocabulary-engine.ts` (the compact core, one instance per
vocabulary), and both return counters built by that single driver rather than reimplementing one.
Durable source, generators, candidate manifests, licence provenance, and conformance evidence remain
in the outer context-management repository under `testing/estimator-accounting/cp-ctx-053/candidates/utok-wasm-v5/`
and `testing/model-tokenizers/cp-ctx-058/`. Both runtimes require only the checked WebAssembly assets,
their checked data tables, and standard JavaScript host APIs; neither performs network, Python,
subprocess, package-install, or native-ABI work.
