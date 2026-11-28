# Third-party notices — ICM ordinary body counters

The ICM product package ships **three** count-only WebAssembly artifacts — two Claude-family engines
(§1) and one compact BPE engine (§2) — and the data tables they read.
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

Each table is **packed offline from a pinned upstream vocabulary** — a `tokenizer.json` for the three
HuggingFace models, and `tiktoken.model` plus `tokenization_kimi.py` for Kimi K3. **How much upstream
surface text a table carries is decided by its RULE, not by policy**, and the three rules differ so
sharply that the answer is stated per rule rather than in general.

**No multi-character surface forms — Gemma-4 and DeepSeek V4 Pro.** Their tables contain **token
ids and merge ranks, and no multi-character surface forms**: `hf-bpe-spm` resolves its merges to id
pairs offline and initialises from code points, so Gemma-4's table carries single-character
(code point, id) pairs and nothing longer, and `hf-bpe-bytelevel` initialises from a 256-entry
byte→id map, so neither engine path reads a multi-character vocabulary string in order to count.

**A reduction — GLM-5.3.** Its vocabulary sets HuggingFace's `ignore_merges`, which emits a single
token for any pre-token that is itself a vocabulary entry — a membership test that cannot be performed
without the surface bytes. Its table carries **893 upstream surface forms, 8,492 bytes**, as decoded
UTF-8 in sorted order. That set is the count-equivalent **reduction** of the 154,820-entry vocabulary,
not the vocabulary: an entry plain BPE already collapses to one symbol is omitted, because both paths
agree on it without it. What remains is overwhelmingly space-prefixed word fragments — 416 CJK, 477
Latin — with the longest at 31 bytes.

**The whole vocabulary — Kimi K3, and this is a difference in kind rather than degree.** tiktoken has
no merges list to resolve offline. `mergeable_ranks` maps a **byte string** to a rank, and the merge
loop looks up the *concatenation* of two adjacent byte strings, so the engine must be able to ask the
rank of an arbitrary slice of the body. There is no id-pair form of that question, and therefore no
reduction available: the table carries **all 163,584 surface forms, 1,105,983 bytes** of decoded UTF-8
in sorted byte order, with a u32 rank each. That is the entire upstream vocabulary, and it is
disclosed here because the reader cannot infer it from the other two rules.

In every case the upstream artifacts themselves — `tokenizer.json`, `tiktoken.model`,
`tokenization_kimi.py` — are **not** redistributed; only the packed table derived from them is.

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
  than the older custom Gemma terms, so those terms are not silently imported.
  **When that external evidence was consulted, because an inference from external artifacts is only
  as good as its provenance:** on **2026-09-11**, anonymously (**no `Authorization` header**), during
  the B1 backend-selection pass. `https://ai.google.dev/gemma/docs/gemma_4_license` returned **200**
  and redirected to `https://ai.google.dev/gemma/apache_2`; the retained page is **259,127 bytes**,
  SHA-256 `7c6d6cc608a14c2f3539d008dd2b177628e8cf9e249c483fe040a423171e5fee`. The terms page
  (`https://ai.google.dev/gemma/terms`, 200, 143,792 bytes, SHA-256
  `5eb557d4488da3f2635f873b271a982152e2a1a44142b4e439d2aed067758232`) is the source of the
  preceding sentence. The absent licence file is not an assumption either: the exact-revision
  Hugging Face tree response enumerated **9 paths with `licenseSiblingPresent: false`**, and the
  model card reported `license: apache-2.0` with `gated: false`. Recorded in a governance evidence
  manifest held by ICM's maintainers and not published. **The retrieval carries no
  recorded timestamp** — the date is established by three independent lines (CDN signed-URL expiry
  epochs embedded in the responses, artifact mtimes, and the B1 report), so the day is solid and the
  time of day is deliberately not stated. If a future revision
  becomes gated or adds a differing licence file, that is a new asset identity and returns for review.
- **GLM-5.3** — `zai-org/GLM-5.3`, revision `aca966e4e02791568aa6a4ced368624b3d897f42`;
  `tokenizer.json` 20,217,442 bytes, SHA-256 `19e773648cb4e65de8660ea6365e10acca112d42a854923df93db4a6f333a82d`.
  **GLM-5.3 License**, from the pinned repository's own `LICENSE` (4,263 bytes, SHA-256
  `96e1622099fc9d6b70c9760f007d99e66d7497eec636b63c60fe208401e9170c`). See `glm-5-3-License.txt`.
  **Not a standard OSI licence**, and its table carries upstream surface forms, so its terms
  are stated rather than summarised by reference: it grants use, copy, modify, merge, publish,
  distribute, sublicense and sell, conditioned on retaining the notice and on legal compliance. One
  further condition reaches commercial use — a Model-as-a-Service business whose aggregate revenue
  exceeds US$10 billion over any consecutive 12 months must pass Z.AI's security review first — which
  does not bind this use. A future revision adding or changing a licence file is a new asset identity
  and returns for review, on the same terms as Gemma above.
- **Kimi K3** — `moonshotai/Kimi-K3`, revision `f831ab66814297da540d832a5235f8e904f29d06`;
  `tiktoken.model` 2,795,286 bytes, SHA-256
  `b6c497a7469b33ced9c38afb1ad6e47f03f5e5dc05f15930799210ec050c5103`. The rule's other half — its
  pre-tokenizer pattern and its two chunk constants — is extracted from the same repository's
  `tokenization_kimi.py` (16,145 bytes, SHA-256
  `f28ea66e2d862a2a5814970b2ce40c2f7d8296ff09aed90a7e7def689b906944`), so two pinned files, not one,
  determine this table's contents.
  **Kimi K3 License**, from the pinned repository's own `LICENSE` (3,065 bytes, SHA-256
  `20c797ce19af0c17de52c6afb144644768a591c521655f5ebf5712c9850f2887`). See `kimi-k3-License.txt`.
  **Not a standard OSI licence**, and this is the table carrying the **entire** upstream vocabulary,
  so its terms are stated rather than summarised by reference. It expressly includes model
  "configuration files" within "Software", and grants use, copy, modify, publish, distribute,
  sublicense and sell, conditioned on retaining the notice and on legal compliance. Two further
  conditions reach commercial use, and **neither binds this use**: a Model-as-a-Service business whose
  aggregate revenue exceeds **US$20 million** over any consecutive 12 months needs a separate Moonshot
  agreement before commercial use; and a commercial product exceeding **100 million monthly active
  users or US$20 million monthly revenue** must prominently display "Kimi K3". Internal use and
  official or certified inference are excepted. A future revision adding or changing a licence file is
  a new asset identity and returns for review, on the same terms as Gemma above.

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
Both runtimes require only the checked WebAssembly assets, their checked data tables, and standard
JavaScript host APIs; neither performs network, Python, subprocess, package-install, or native-ABI
work.

The Claude-family engines' source, generators, candidate manifests, licence provenance, research
reports and much of their conformance evidence are held by ICM's maintainers and are not published.
The `sourcePath` and `evidenceRef` fields in `qualified-inventory.json`, in the asset manifests beside
it and in `lib/accounting/model-registrations.ts` are the maintainers' references: they name those
maintainer-held paths and results, and some of them are not in this repository. In
`qualified-inventory.json` these are both Claude engines' `sourcePath` values, the all-family
engine's rebuild evidence (`testing/model-tokenizers/cp-ctx-058/results/all-family-rebuild-pass.json`)
and the Opus engine's research report (`Artifacts_Agents/research/2026-09-03_icm-claude-tokenizer-phase-b.md`).

What a public builder can verify:

- every shipped engine and table against its byte pin (size and SHA-256) in
  `qualified-inventory.json`, the same check ICM makes before it executes or interprets the file;
- the compact BPE engine (§2) against its source, `tools/bpec-wasm` in this repository, with its
  table packers in `tools/bpec-pack`.

## 6. npm packages ICM ships and runs

A built packet carries these packages in its `node_modules/` folder and runs them:

| Package | Version | Licence | Used for | Licence text |
|---|---|---|---|---|
| `@anthropic-ai/tokenizer` | 0.0.4 | Its `package.json` says Apache-2.0; its shipped `LICENSE` file is MIT text ("Copyright 2023 Anthropic, PBC.") | The fallback body counter (`lib/accounting/legacy-body-counter.ts`) | `node_modules/@anthropic-ai/tokenizer/LICENSE` |
| `tiktoken` | 1.0.22 | MIT ("Copyright (c) 2022 OpenAI, Shantanu Jain") | Loaded by `@anthropic-ai/tokenizer` (`tiktoken/lite`) | The npm package carries no licence file; its text is reproduced in `THIRD_PARTY_NOTICES.md` |
| `gpt-tokenizer` | 3.4.0 | MIT | The o200k body counter (`lib/accounting/o200k-body-counter.ts`) | `node_modules/gpt-tokenizer/LICENSE` |
