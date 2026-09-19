# `bpec-wasm` — the compact count-only WebAssembly BPE core

CP-ctx-058 Phase B, landings B-L1 (rule 1), B-L2 (rule 2) and B-L4 (rule 3). Build tooling, **not** part of the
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
| 2 | `hf-bpe-bytelevel-r1` | DeepSeek V4 Pro, GLM-5.3 | Regex `Split` chain → ByteLevel → per-piece BPE. One initial symbol per **byte**. GLM adds `ignore_merges`. |
| 3 | `tiktoken-r1` | Kimi K3 | Wrapper chunking → `find_iter` pre-tokenization → BPE keyed by **byte string**, not by id pair. |

**One rule, two models, and the split chains are not alike** — DeepSeek's is **3** `Split` steps, GLM's is
**1** (the cl100k-family alternation). B-L2 predicted 4 for GLM before its vocabulary was parsed; measured
from the packed headers it is 1, and the engine's recursion-depth note is corrected accordingly.

### `ignore_merges` (B-L3, GLM only)

A pre-token whose ByteLevel surface is itself a vocabulary entry is ONE token, with no merges run. Done
literally that needs the whole vocabulary's surface forms — the plan sized GLM's at ~1.44 MB. It does not,
because only the surfaces where the two paths DISAGREE are load-bearing: if plain BPE already collapses a
surface to one symbol, both answer 1 and storing it changes nothing. Measured over 154,820 entries: 1,095
do not decode to valid UTF-8 (so can never BE a pre-token), 152,832 collapse, and **893 do not** — 8,492
bytes of decoded UTF-8, longest 31, a 12,076-byte packed section against ~2.06 MB for a full index.

It arrives as a **flag bit plus an APPENDED section**, so Gemma's and DeepSeek's packed tables are
byte-identical under the extended layout and still bind: no re-pack, no format version bump — the same
extension shape `preBytes` used at B-L2.

⚠ **THE 229-ROW ORACLE IS BLIND TO THIS FEATURE.** Measured, not assumed: strip the flag and the section
and the oracle still scores **229/229 with zero rows moved**, because no oracle row contains a pre-token
whose count `ignore_merges` changes. So "disable it" is a control that reads exactly like a healthy one,
and conformance is not evidence the feature works. What is: every one of the 893 stored surfaces must
count 1 (a suite leaf), and every one of the 153,455 whole-pre-token vocabulary surfaces must count 1
(`verify-ignore-merges.mjs`, against the pinned source — 0 failures, against a firing 893-failure control).

Rules 1 and 2 share the merge engine (`merge_count`) and differ only in initialisation and
pre-tokenization. **Rule 2's patterns travel in the table, not in this artifact**, because GLM's split
chain is not DeepSeek's — hard-coding one model's patterns would need a rule per model and defeat the
"add a model, ship a data file" property.

### `tiktoken` (B-L4, Kimi K3) — the rule that cannot share the merge engine

Rules 1 and 2 are HuggingFace BPE: a merge is a **(left id, right id)** pair, resolved offline by the
packer, which is why their tables carry ids and ranks and no upstream surface strings. tiktoken has no
merges list at all. `mergeable_ranks` maps a **byte string** to a rank and the loop merges the adjacent
pair whose *concatenation* ranks lowest (`tiktoken/_educational.py:98-99`). The selection policy is the
same — lowest rank, leftmost on ties, so `Heap` is reused — but the **rank source** differs, and that is
why rule 3 runs its own `merge_tiktoken` over byte offsets and why its table carries surface forms.

A symbol IS its starting byte offset: merging unlinks the following symbol and never moves a start, so
every merge candidate is a contiguous slice `piece[i..end]` and no concatenation is ever materialised.

**DD-4, and it is the largest redistribution fact in Phase B.** The table carries the **whole**
vocabulary — **163,584** surfaces, **1,105,983** decoded bytes — where GLM carries 893 and the other two
carry none. Section 2,414,676 B, table **2,416,068 B**, packed **1,006,732 B**. The packer's figure and an
independently pre-computed projection agree to the byte (**delta 0**). Kimi's licence is **non-OSI**, so
`NOTICES.md` §3 must be re-stated again, as GLM already forced once.

**The whole-piece short-circuit needs no section of its own, and for a stronger reason than "the map is
shared": it is COUNT-INERT for this vocabulary.** All 163,584 surfaces reconstruct to exactly one symbol
under plain BPE — **0** load-bearing against GLM's 893 — which is structural for a tiktoken-*trained*
vocabulary, since every entry was made by merging two existing entries. Measured with two firing
controls: a synthetic unreachable entry scores 3, and deleting one 2-byte entry makes 97 surfaces
load-bearing. It is retained because it is what the reference does and it skips the merge loop on the
common case. **The error is asymmetric**: over-firing returns 1 where BPE returns more and conformance
catches it (955 of the corpus's 1,203 pre-tokens are not in the vocabulary); under-firing is invisible
*and* count-safe, because plain BPE returns the same 1.

**Chunking is part of the rule, not a performance detail**, and both seams DISCRIMINATE — contradicting
the expectation that a corpus averaging 17 code points could not reach them. `kimi-official-400k-seam` is
**400,100** code points, exactly 100 past the outer seam; `long-cjk-256k-plus` holds a **90,000**-code-point
run against the 25,000 cap. Perturbing `outerChunk` by ±1 moves 1 row, `maxRun` by ±1 moves 1 row, and
disabling chunking moves 2 — each figure reproduced **identically by the Python oracle and by this
engine**. The two constants travel in the table, so a tiktoken model without the wrapper ships 0/0.

The run cap is also what **bounds this rule's workspace**: a homogeneous run cannot exceed `maxRun` code
points, so the largest pre-token — and with it the merge workspace — cannot grow with the body the way
rule 1's does.

⚠ **`BEHAVIOR_MATCHED_ONLY` reproduces `find_iter`, which DROPS the text between matches**; HuggingFace's
`Isolated` keeps it. The two agree only while the pattern is exhaustive, which is measured true on all 210
corpus rows (**zero** gap bytes) and is an unproven premise for any other input — so the algorithm is
reproduced rather than approximated. The validator refuses `Isolated` on a rule-3 table outright, so the
wrong behavior is **unrepresentable** rather than merely untaken.

## Reproduction

Same-host build determinism, verified: two builds from **fresh** `CARGO_TARGET_DIR`s produced
byte-identical output.

```
engine bytes   934801
engine sha256  a94b831dec2f02663206f7c7e384086185ee251cc03925b0f826e720a4ecc19c
```

**B-L4 moved it 910,013 → 934,801 B**, in two parts worth separating: **+21,952** for the `unicode-script`
tables Kimi's `\p{Han}` needs, and **+2,836** for rule 3's own code. That is **89.15%** of the 1 MiB bound
(113,775 B of headroom). B-L2's forward figure for this feature was +21,950 on its own base — within **2
bytes**, which is corroboration rather than inheritance: the base was re-measured here first, and the
910,013-byte artifact was reproduced byte-identically before any delta was trusted.

**`unicode-script` necessity was ESTABLISHED, not assumed**, by the same one-variable method B-L3 used for
`unicode-case`: built without the feature, the Kimi pattern is **refused at compile** (`error parsing
pattern 0`); restored, it compiles. Rejected on the standing rule that the pattern IS the counting rule and
travels verbatim — rewriting `\p{Han}` to dodge the tables would change the rule.

**`fancy-regex` is not merely adequate here, it is what the reference itself uses.** tiktoken's compiled
core carries the `fancy-regex` marker string, so the oracle's regex engine and this engine's are the same
crate — which is why the `&&` character-class intersections (`[\p{Lu}…&&[^\p{Han}]]`) that no ECMAScript
engine will parse compile unchanged here, and why the B1 report had to reject `js-tiktoken` over exactly
that construct.

**B-L3 item 1 moved it 862,191 → 910,013 B**, in two parts worth separating: **+972** for the
`ignore_merges` lookup itself, and **+46,850** for the `unicode-case` tables GLM's `(?i:'s|'t|…)` pattern
needs. That leaves **13.2% under the 1 MiB bound** (138,563 B of headroom), against B-L2's forward
projection of 911,725 B — close, but the base had moved twice since, which is why each landing re-measures
rather than inheriting.

**The `unicode-case` requirement was ESTABLISHED, not assumed**, by changing one variable at a time. Built
WITHOUT the feature, GLM's table was REFUSED at `init_adopt`. The same table with its `ignore_merges`
section STRIPPED was still refused — so the cause is the regex, not the new section. DeepSeek's table
carrying a SYNTHETIC section BOUND and counted through it (`count("aardvark")` = 1 via the section,
`count("aardvarkX")` = 4 via BPE, so the short-circuit neither failed nor over-fired) — so the section code
is sound. Adding the feature alone then bound GLM. Rejected: rewriting `(?i:` as `(?i-u:` to dodge the
tables, because the pattern IS the counting rule and travels verbatim.

B-L2's artifact was 862,521 B / `9d51b8a6…`; B-L3 item 0's streaming rewrite of rule 2's split expansion took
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

| | Gemma-4 E4B (rule 1) | DeepSeek V4 Pro (rule 2) | GLM-5.3 (rule 2 + `ignore_merges`) |
| --- | --- | --- | --- |
| Upstream JSON | 32,169,626 B | 6,367,146 B | 20,217,442 B |
| Data file (zstd-19) | 4,129,242 B | 984,733 B | 2,479,706 B |
| Table, decompressed | 8,393,360 B | 2,045,092 B | 5,159,636 B |
| — of which surface forms | 0 | 0 | **12,076 B** (893 entries) |
| Split steps | none (no regex) | 3 | **1** |
| Linear memory, steady | 9.31 MiB | **3.75 MiB** | **6.94 MiB** |
| — steady **over** its own table | +1.25 MiB | +1.74 MiB | **+2.02 MiB** |
| Linear memory, high-water | **109.81 MiB** | **19.25 MiB** | **22.25 MiB** |
| Cold init | 14.1 ms | 6.6 ms | 12.6 ms |
| Conformance | **217/217** | **1,476/1,476** | **229/229** |

⚠ **"steady = table + ~1.2 MiB" DOES NOT HOLD**, and B-L3 is where that became visible. The addend is
compiled regex state, so it rises with the pattern: Gemma compiles none, DeepSeek three patterns, and GLM
one — but the largest, and the only one pulling in `unicode-case`. Its addend is the biggest of the three
despite having the fewest steps. Nothing here is projectable from table size; each model is measured.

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

### Three models resident — B-L3, and the clause the bound is actually stated in

The bound's first clause is **steady resident with all four models loaded ≤ 29 MiB**. Three of the four
are now measurable, identically on Node 24, Bun 1.3.14 win32 and Bun 1.3.14 linux:

| three models resident | total | vs 29 MiB |
| --- | ---: | --- |
| **steady** (9.31 + 3.75 + 6.94) | **20.00 MiB** | **within**, with 9 MiB left for Kimi |

That headroom is the number B-L4 has to fit into, and it is not obviously comfortable: GLM's steady
addend over its own table was +2.02 MiB, the largest of the three, so Kimi's is a measurement rather than
a subtraction. B-L2 projected ~27 MiB for four models; this says the projection was in the right region
but arrived at differently, since the per-model addend turned out not to be a constant.

### Four models resident — B-L4, and the clause still holds

Measured on FRESH instances, identical on Node 24 / win32, Bun 1.3.14 / win32 and Bun 1.3.14 / linux
(ELF confirmed, not the Windows binary reached through interop):

| model | table (decoded) | steady | addend over table |
|---|---:|---:|---:|
| gemma-4-e4b-it | 8.00 MiB | 9.31 MiB | +1.31 |
| deepseek-v4-pro | 1.95 MiB | 3.75 MiB | +1.80 |
| glm-5-3 | 4.92 MiB | 6.94 MiB | +2.02 |
| **kimi-k3** | **2.30 MiB** | **4.56 MiB** | **+2.26** |
| **total steady** | | **24.56 MiB** | vs the **29 MiB** ceiling |

`withinCeilingSteady = true`, with 4.44 MiB spare. The paragraph above called Kimi's addend "a
measurement rather than a subtraction" and that was right: the series 1.31 / 1.80 / 2.02 / 2.26 is not
constant — it tracks compiled regex state, and Kimi's single pattern is the most complex of the four
(eight alternatives, character-class intersections, and the only one needing `unicode-script`). B-L2's
~27 MiB projection for four models lands in the right region by a different route.

**The ladder holds a result worth stating, because it was predicted from structure before it was
measured.** Kimi's `whitespace256k` costs **1.12 MiB** against DeepSeek's 15.31 and GLM's 15.25 — yet
all three patterns contain the same `\s+(?!\S)` lookahead whose backtracking stack B-L3 attributed
that cost to. The difference is `maxRun`: Kimi's wrapper caps a homogeneous run at 25,000 code points
BEFORE the regex ever sees it, so the matched run cannot scale with the body. Rules 1 and 2 have no
such cap. This is the one rule whose workspace is bounded by its own chunking.

| model | ascii256k | whitespace256k | cjk256k | join2_35m |
|---|---:|---:|---:|---:|
| gemma-4-e4b-it | 10.81 | 12.62 | 9.62 | **102.25** |
| deepseek-v4-pro | 0.31 | 15.31 | 0.81 | 2.38 |
| glm-5-3 | 0.00 | 15.25 | 0.81 | 2.38 |
| **kimi-k3** | **0.00** | **1.12** | **0.81** | **2.38** |

These figures REPRODUCE the independent audit's F-5 table exactly, which is what establishes that
§7.77's older ladder (DeepSeek 4.00 / 19.00 / 19.00 / 19.00, steadies 9.25 / 3.69) was CUMULATIVE
rather than per-shape. Cold init: Gemma 14.0 ms, DeepSeek 5.9, GLM 11.1, Kimi 12.6.

### The shape ladder is now FRESH per shape — clause (iii), and it changed the readings

The harness measured all four shapes on ONE ladder instance, in `SHAPES` order, which is correct for
attribution ("which shape was FIRST to demand this much") and **wrong as a per-shape cost**: linear memory
never shrinks, so every later shape inherits the peak. B-L3 item 1 added a fresh bind per shape beside the
cumulative reading — both are kept, because they answer different questions.

The correction is not cosmetic. Growth in MiB for each shape alone, on an instance that has counted
nothing else:

| model | ascii 256 KiB | whitespace 256 KiB | CJK 256 KiB | join 2.35 MiB |
| --- | ---: | ---: | ---: | ---: |
| Gemma-4 (rule 1) | 10.81 | 12.62 | 9.62 | 102.25 |
| DeepSeek (rule 2) | 0.31 | 15.31 | 0.81 | 2.38 |
| **GLM (rule 2)** | **0.00** | **15.25** | **0.81** | **2.38** |

Read against the cumulative rows the same run produces — GLM `0.00 / 15.25 / 15.25 / 15.25` — the
cumulative figure overstated CJK by **19×** and the production-realistic 2.35 MiB join by **6×**. Gemma's
was wrong in BOTH directions (whitespace understated at 10.81 against a true 12.62, CJK overstated at
10.81 against 9.62), because its shapes are not monotonic in `SHAPES` order. A cumulative ladder reported
as per-shape cost is a high-water wearing a different label.

Two things follow for GLM. It inherits DeepSeek's `\s+(?!\S)` lookahead cost almost exactly (15.25 against
15.31) because they share that alternative — that peak is the backtracking stack, not BPE, and the
instance recycle is what bounds it. And on everything that is not an adversarial whitespace run it is
**flat in the body**: 0.00 for 256 KiB of ASCII, 2.38 MiB for a 2.35 MiB join, or ~1.0× — the property
item 0's streaming rewrite bought, holding for a third vocabulary.
